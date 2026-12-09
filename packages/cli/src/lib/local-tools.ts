import { Mode, toolInputSchemas, type ModeType } from "@principia/shared"
import { mkdir, open, readdir, readFile, realpath, stat, writeFile } from "fs/promises"
import { dirname, isAbsolute, join, relative, resolve } from "path"

const MAX_FILE_SIZE = 10_000
const MAX_RESULTS = 200
const MAX_MATCHES = 50
const MAX_OUTPUT = 20_000
const DEFAULT_TIMEOUT = 30_000

function isOutsideWorkspace(workspace: string, target: string) {
    const rel = relative(workspace, target)

    return rel.startsWith("..") || isAbsolute(rel)
}

async function resolveInsideCwd(path: string) {
    const workspace = await realpath(process.cwd())
    const resolved = resolve(workspace, path)

    if (isOutsideWorkspace(workspace, resolved)) {
        throw new Error("Path is outside the project directory")
    }

    // Enforce containment against filesystem targets, not only path strings:
    // an interior component may be a symlink pointing outside the workspace.
    // Walk up to the nearest existing ancestor and verify its real location.
    let existing = resolved

    while (true) {
        try {
            await stat(existing)
            break
        } catch {
            const parent = dirname(existing)

            if (parent === existing) break

            existing = parent
        }
    }

    if (isOutsideWorkspace(workspace, await realpath(existing))) {
        throw new Error("Path is outside the project directory")
    }

    if (existing === resolved) {
        // The target itself exists: canonicalize it so later operations
        // (read, spawn cwd, traversal) cannot escape through a symlink.
        const realResolved = await realpath(resolved)

        if (isOutsideWorkspace(workspace, realResolved)) {
            throw new Error("Path is outside the project directory")
        }

        return { cwd: workspace, resolved: realResolved }
    }

    // New file: the existing parent chain is verified above and the
    // resolved string is contained, so creation cannot escape the workspace.
    return { cwd: workspace, resolved }
}

const STREAM_CHUNK_BYTES = 64 * 1024
const MAX_PENDING_LINE_CHARS = 1_000_000
const MAX_STDERR_RETAINED_CHARS = 64 * 1024

async function drainTextStream(stream: ReadableStream<Uint8Array> | null, onText: (text: string) => void) {
    if (!stream) return

    const reader = stream.getReader()
    const decoder = new TextDecoder()

    try {
        while (true) {
            const { done, value } = await reader.read()

            if (done) break

            onText(decoder.decode(value, { stream: true }))
        }

        const rest = decoder.decode()

        if (rest) onText(rest)
    } finally {
        reader.releaseLock()
    }
}

// Retains only a bounded prefix of a stream while counting every char, so
// value() reproduces the previous truncate() output exactly (same prefix,
// same true total) without buffering the whole stream.
function makeBoundedAccumulator(limit: number) {
    let text = ""
    let total = 0

    return {
        push(chunk: string) {
            total += chunk.length

            if (text.length <= limit) {
                text += chunk.slice(0, limit + 1 - text.length)
            }
        },
        value() {
            return text.length > limit ? `${text.slice(0, limit)}\n... (truncated, ${total} total chars)` : text
        },
    }
}

export type ExecuteLocalToolOptions = {
    signal?: AbortSignal
}

export async function executeLocalTool(toolName: string, input: unknown, mode: ModeType, options?: ExecuteLocalToolOptions) {
    options?.signal?.throwIfAborted()
    if (mode === Mode.PLAN && !["readFile", "listDirectory", "glob", "grep"].includes(toolName)) {
        throw new Error(`Tool ${toolName} is not available in PLAN mode`)
    }

    switch (toolName) {
        case "readFile": {
            const { path } = toolInputSchemas.readFile.parse(input)
            const { resolved } = await resolveInsideCwd(path)

            // Read in bounded chunks so a huge file cannot exhaust memory.
            // The retained prefix and the exact total length match a full read.
            const handle = await open(resolved, "r")

            let prefix = ""
            let totalLength = 0

            try {
                const decoder = new TextDecoder()
                const buffer = Buffer.alloc(STREAM_CHUNK_BYTES)

                while (true) {
                    const { bytesRead } = await handle.read(buffer, 0, buffer.length)

                    if (bytesRead === 0) break

                    const text = decoder.decode(buffer.subarray(0, bytesRead), { stream: true })

                    totalLength += text.length

                    if (prefix.length <= MAX_FILE_SIZE) {
                        prefix += text.slice(0, MAX_FILE_SIZE + 1 - prefix.length)
                    }
                }

                const rest = decoder.decode()

                totalLength += rest.length

                if (prefix.length <= MAX_FILE_SIZE) {
                    prefix += rest.slice(0, MAX_FILE_SIZE + 1 - prefix.length)
                }
            } finally {
                await handle.close()
            }

            return totalLength > MAX_FILE_SIZE ? { content: prefix.slice(0, MAX_FILE_SIZE), truncated: true, totalLength } : { content: prefix }
        }

        case "listDirectory": {
            const { path } = toolInputSchemas.listDirectory.parse(input)
            const { cwd, resolved } = await resolveInsideCwd(path)
            const entries = await readdir(resolved)
            const results: { name: string, type: "file" | "directory" }[] = []

            for (const entry of entries) {
                if (entry.startsWith(".") || entry === "node_modules") continue

                // Skip entries whose symlink target escapes the workspace.
                try {
                    if (isOutsideWorkspace(cwd, await realpath(join(resolved, entry)))) continue
                } catch {
                    // Unresolvable entries (e.g. broken symlinks) keep the
                    // previous behavior and surface via stat below.
                }

                const info = await stat(join(resolved, entry))
                results.push({ name: entry, type: info.isDirectory() ? "directory" : "file" })
            }

            results.sort((a, b) =>
                a.type !== b.type ? (a.type === "directory" ? -1 : 1) : a.name.localeCompare(b.name),
            )

            return { path: relative(cwd, resolved) || ".", entries: results }
        }

        case "glob": {
            const { pattern, path } = toolInputSchemas.glob.parse(input)
            const { cwd, resolved } = await resolveInsideCwd(path)
            const glob = new Bun.Glob(pattern)
            const files: string[] = []
            let truncated = false

            for await (const match of glob.scan({ cwd: resolved, dot: false, onlyFiles: true })) {
                if (match.includes("node_modules")) continue

                // Skip matches whose symlink target escapes the workspace.
                try {
                    if (isOutsideWorkspace(cwd, await realpath(resolve(resolved, match)))) continue
                } catch {
                    // Unresolvable matches keep the previous behavior.
                }

                if (files.length >= MAX_RESULTS) {
                    truncated = true
                    break
                }

                files.push(relative(cwd, resolve(resolved, match)))
            }

            files.sort()

            return { files, ...(truncated ? { truncated: true } : {}) }
        }

        case "grep": {
            const { pattern, path, include } = toolInputSchemas.grep.parse(input)
            const { cwd, resolved } = await resolveInsideCwd(path)

            const args = [
                "-rn",
                "--color=never",
                "--exclude-dir=node_modules",
                "--exclude-dir=.git",
                "-E",
            ]

            // Note: `grep -r` only follows symlinks listed on the command line
            // (already canonicalized above), not ones met during recursion.

            if (include) args.push(`--include=${include}`)

            args.push(pattern, resolved)

            const proc = Bun.spawn(["grep", ...args], { cwd, stdout: "pipe", stderr: "pipe" })

            const onAbort = () => proc.kill()
            options?.signal?.addEventListener("abort", onAbort, { once: true })

            const matches: { file: string, line: number, content: string }[] = []
            let parsedLines = 0
            let linesAtCap = 0
            let pending = ""
            let sawContent = false
            let newlineCount = 0
            let leadingNewlines = 0
            let trailingNewlines = 0
            let leadingDone = false
            let stderr = ""

            const countNewlines = (value: string) => value.split("\n").length - 1

            const parseGrepLine = (line: string) => {
                parsedLines++

                const match = line.match(/^(.+?):(\d+):(.*)$/)

                if (match) {
                    matches.push({
                        file: relative(cwd, match[1]!),
                        line: Number(match[2]),
                        content: match[3]!,
                    })

                    if (matches.length === MAX_MATCHES && linesAtCap === 0) {
                        linesAtCap = parsedLines
                    }
                }
            }

            // Consume stdout as it arrives: parse lines only until the match
            // cap is hit, count every line exactly for totalMatches, and
            // never retain the full output.
            const onStdoutChunk = (text: string) => {
                newlineCount += countNewlines(text)

                if (!leadingDone) {
                    const first = text.search(/\S/)

                    if (first === -1) {
                        leadingNewlines += countNewlines(text)
                    } else {
                        leadingNewlines += countNewlines(text.slice(0, first))
                        leadingDone = true
                        sawContent = true
                    }
                }

                const last = text.match(/\S\s*$/)

                if (last?.index !== undefined) {
                    trailingNewlines = countNewlines(text.slice(last.index + 1))
                    sawContent = true
                } else {
                    trailingNewlines += countNewlines(text)
                }

                if (matches.length >= MAX_MATCHES) return

                pending += text

                let index: number

                while ((index = pending.indexOf("\n")) !== -1) {
                    parseGrepLine(pending.slice(0, index))
                    pending = pending.slice(index + 1)

                    if (matches.length >= MAX_MATCHES) {
                        pending = ""
                        break
                    }
                }

                if (pending.length > MAX_PENDING_LINE_CHARS && matches.length < MAX_MATCHES) {
                    // Pathological single line without newlines: flush it
                    // bounded instead of growing without limit.
                    parseGrepLine(pending)
                    pending = ""
                }
            }

            let exitCode: number

            try {
                await Promise.all([
                    drainTextStream(proc.stdout, onStdoutChunk),
                    drainTextStream(proc.stderr, (text) => {
                        if (stderr.length < MAX_STDERR_RETAINED_CHARS) {
                            stderr += text.slice(0, MAX_STDERR_RETAINED_CHARS - stderr.length)
                        }
                    }),
                ])

                exitCode = await proc.exited
            } finally {
                options?.signal?.removeEventListener("abort", onAbort)
            }

            options?.signal?.throwIfAborted()

            if (exitCode !== 0 && exitCode !== 1) throw new Error(`grep failed: ${stderr.trim()}`)
            if (!sawContent) return { matches: [], message: "No matches found" }

            const totalMatches = newlineCount - leadingNewlines - trailingNewlines + 1
            const truncated = matches.length >= MAX_MATCHES && totalMatches > linesAtCap

            return { matches, ...(truncated ? { truncated: true, totalMatches } : {}) }
        }

        case "writeFile": {
            const { path, content } = toolInputSchemas.writeFile.parse(input)
            const { cwd, resolved } = await resolveInsideCwd(path)
            await mkdir(dirname(resolved), { recursive: true })
            await writeFile(resolved, content, "utf-8")

            return {
                success: true as const,
                path: relative(cwd, resolved),
                bytesWritten: Buffer.byteLength(content, "utf-8"),
            }
        }

        case "editFile": {
            const { path, oldString, newString } = toolInputSchemas.editFile.parse(input)
            const { cwd, resolved } = await resolveInsideCwd(path)
            const content = await readFile(resolved, "utf-8")
            const occurrences = content.split(oldString).length - 1

            if (occurrences === 0) throw new Error("oldString not found in file")
            if (occurrences > 1) throw new Error(`oldString is ambiguous found ${occurrences} matches`)

            await writeFile(resolved, content.replace(oldString, newString), "utf-8")

            return { success: true as const, path: relative(cwd, resolved) }
        }

        case "bash": {
            const { command, timeout = DEFAULT_TIMEOUT } = toolInputSchemas.bash.parse(input)

            const proc = Bun.spawn(["bash", "-c", command], {
                cwd: (await resolveInsideCwd(".")).resolved,
                stdout: "pipe",
                stderr: "pipe",
                env: { ...process.env, TERM: "dumb" },
            })

            const timer = setTimeout(() => proc.kill(), timeout)
            const onAbort = () => proc.kill()
            options?.signal?.addEventListener("abort", onAbort, { once: true })

            // Drain both streams concurrently while retaining only a bounded
            // prefix of each; the rest is counted (not kept) as it arrives
            // so large outputs cannot exhaust memory. The accumulator
            // reproduces the previous truncate() output exactly,
            // including the true total.
            const stdoutAccum = makeBoundedAccumulator(MAX_OUTPUT)
            const stderrAccum = makeBoundedAccumulator(MAX_OUTPUT)
            let exitCode: number

            try {
                await Promise.all([
                    drainTextStream(proc.stdout, (text) => stdoutAccum.push(text)),
                    drainTextStream(proc.stderr, (text) => stderrAccum.push(text)),
                ])

                exitCode = await proc.exited
            } finally {
                clearTimeout(timer)
                options?.signal?.removeEventListener("abort", onAbort)
            }

            options?.signal?.throwIfAborted()

            return {
                stdout: stdoutAccum.value(),
                stderr: stderrAccum.value(),
                exitCode,
            }
        }

        default:
            throw new Error(`Unknown tool: ${toolName}`)
    }
}