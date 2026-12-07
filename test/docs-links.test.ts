import { describe, expect, test } from "bun:test"
import fs from "node:fs"
import path from "node:path"

// Every relative link in the repository's Markdown files must point at a file that exists, and a `#fragment` must match
// a heading in that file. The docs are split across many files, so a rename is easy to get half done.

const ROOT = path.join(import.meta.dir, "..")
const SKIP_DIRS = new Set(["node_modules", "references", ".git"])

function markdownFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (SKIP_DIRS.has(entry.name)) return []
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) return markdownFiles(full)
    return entry.name.endsWith(".md") ? [full] : []
  })
}

/** GitHub's heading anchor: lower case, backticks and punctuation dropped, spaces to hyphens. */
function anchor(heading: string): string {
  return heading
    .toLowerCase()
    .replace(/[`*]/g, "")
    .replace(/[^\w\- ]/g, "")
    .trim()
    .replaceAll(" ", "-")
}

const withoutCode = (text: string) => text.replace(/```[\s\S]*?```/g, "")

function headings(file: string): Set<string> {
  const text = withoutCode(fs.readFileSync(file, "utf8"))
  return new Set([...text.matchAll(/^#{1,6} (.+)$/gm)].map((m) => anchor(m[1] ?? "")))
}

/** Why a link from `file` does not resolve, or undefined when it does (or is not a relative link). */
function problemWith(file: string, target: string): string | undefined {
  if (/^(https?:|mailto:)/.test(target)) return undefined
  const [rel = "", fragment] = target.split("#")
  const resolved = rel ? path.resolve(path.dirname(file), rel) : file
  if (!fs.existsSync(resolved)) return `missing file: ${target}`
  if (fragment && resolved.endsWith(".md") && !headings(resolved).has(fragment)) return `missing heading: ${target}`
  return undefined
}

function brokenLinks(file: string): string[] {
  const text = withoutCode(fs.readFileSync(file, "utf8"))
  const targets = [...text.matchAll(/\]\(([^)\s]+)\)/g)].map((m) => m[1] ?? "")
  return targets.flatMap((target) => problemWith(file, target) ?? [])
}

describe("Markdown links", () => {
  const files = markdownFiles(ROOT)

  test("the docs are found", () => {
    expect(files.length).toBeGreaterThan(10)
  })

  for (const file of files) {
    test(path.relative(ROOT, file), () => {
      expect(brokenLinks(file)).toEqual([])
    })
  }
})
