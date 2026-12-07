import { afterAll, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { editPreview } from "../../src/bridge/edit-preview.js"
import { decidePermission, type PermissionAssertInput } from "../../src/bridge/permissions.js"

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-edit-preview-"))
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }))

function file(name: string, text: string): string {
  const full = path.join(dir, name)
  fs.writeFileSync(full, text)
  return full
}

const call = (name: string, rawInput: Record<string, unknown>) => ({ name, kind: "edit", rawInput })

describe("the diff shown before an agy edit is allowed", () => {
  test("edit_file (Gemini, F13): the change as OpenCode's own patch, relative path, OpenCode field names", async () => {
    const target = file("a.ts", "const a = 1\nconst b = 2\n")
    const preview = await editPreview(
      call("edit_file", { Path: target, Edits: [{ Target: "const b = 2", Replacement: "const b = 3" }] }),
      dir,
    )
    expect(preview?.files).toHaveLength(1)
    expect(preview?.files[0]).toMatchObject({ file: "a.ts", status: "modified", additions: 1, deletions: 1 })
    expect(preview?.files[0].patch).toContain("-const b = 2\n+const b = 3")
    expect(preview?.input).toEqual({ path: "a.ts", oldString: "const b = 2", newString: "const b = 3" })
  })

  test("a single change as agy 1.5.25 asks for it: top-level Target/Replacement, with context lines", async () => {
    const target = file("app.ts", "const a = 1\nconst b = 2\nconst c = 3\n")
    const preview = await editPreview(
      {
        name: "edit_file",
        kind: "edit",
        rawInput: { Path: target, Replacement: "const b = 20", Target: "const b = 2" },
        locations: [{ path: target }],
      },
      dir,
    )
    expect(preview?.files[0].patch).toContain(" const a = 1\n-const b = 2\n+const b = 20\n const c = 3")
  })

  test("no preview when agy's input names another file than the one the permission is asked for", async () => {
    const asked = file("asked.ts", "a\n")
    const preview = await editPreview(
      {
        name: "write_file",
        kind: "edit",
        rawInput: { Path: "/etc/hosts", Content: "x" },
        locations: [{ path: asked }],
      },
      dir,
    )
    expect(preview).toBeUndefined()
  })

  test("the same file named in two forms (/tmp and its resolved /private/tmp) still gets its preview", async () => {
    const target = file("same.ts", "a\n")
    const preview = await editPreview(
      {
        name: "edit_file",
        kind: "edit",
        rawInput: { Path: target, Target: "a", Replacement: "b" },
        locations: [{ path: fs.realpathSync(target) }],
      },
      dir,
    )
    expect(preview?.files[0].patch).toContain("-a\n+b")
  })

  test("several chunks are applied in order and all listed", async () => {
    const target = file("b.ts", "one\ntwo\nthree\n")
    const preview = await editPreview(
      call("multi_replace_file_content", {
        TargetFile: target,
        ReplacementChunks: [
          { TargetContent: "one", ReplacementContent: "1" },
          { TargetContent: "three", ReplacementContent: "" },
        ],
      }),
      dir,
    )
    expect(preview?.files[0]).toMatchObject({ additions: 2, deletions: 2 })
    expect(preview?.input).toMatchObject({ edits: [{ oldString: "one", newString: "1" }, { oldString: "three" }] })
  })

  test("write_file to a new file shows every line added", async () => {
    const preview = await editPreview(
      call("write_file", { Path: path.join(dir, "new.txt"), Content: "x\ny\n", Overwrite: true }),
      dir,
    )
    expect(preview?.files[0]).toMatchObject({ file: "new.txt", status: "added", additions: 2, deletions: 0 })
    expect(preview?.input).toEqual({ path: "new.txt", content: "x\ny\n" })
  })

  test("no preview when the edit would not apply cleanly: target missing or found twice", async () => {
    const target = file("c.ts", "same\nsame\n")
    const missing = call("edit_file", { Path: target, Edits: [{ Target: "absent", Replacement: "x" }] })
    const twice = call("edit_file", { Path: target, Edits: [{ Target: "same", Replacement: "x" }] })
    expect(await editPreview(missing, dir)).toBeUndefined()
    expect(await editPreview(twice, dir)).toBeUndefined()
  })

  test("AllowMultiple replaces every occurrence", async () => {
    const target = file("d.ts", "same\nsame\n")
    const preview = await editPreview(
      call("replace_file_content", {
        TargetFile: target,
        TargetContent: "same",
        ReplacementContent: "new",
        AllowMultiple: true,
      }),
      dir,
    )
    expect(preview?.files[0]).toMatchObject({ additions: 2, deletions: 2 })
  })

  test("a relative path, or a file too large to read, gets no preview", async () => {
    expect(await editPreview(call("write_file", { Path: "rel.txt", Content: "x" }), dir)).toBeUndefined()
    const big = file("big.txt", "x".repeat(1024 * 1024 + 1))
    expect(
      await editPreview(call("edit_file", { Path: big, Edits: [{ Target: "x", Replacement: "y" }] }), dir),
    ).toBeUndefined()
  })
})

describe("the permission request carries the preview without changing what is decided", () => {
  const params = (rawInput: Record<string, unknown>) => ({
    sessionId: "s",
    toolCall: { name: "edit_file", kind: "edit", rawInput, locations: [{ path: rawInput.Path as string }] },
    options: [
      { optionId: "allow", kind: "allow_once", name: "Allow" },
      { optionId: "deny", kind: "reject_once", name: "Deny" },
    ],
  })

  test("an edit request gets files and input; action, resources and save are as before", async () => {
    const target = file("e.ts", "a\n")
    const asked: PermissionAssertInput[] = []
    const outcome = await decidePermission(
      { assert: async (input) => void asked.push(input) },
      { sessionID: "s", agent: "build", cwd: dir },
      params({ Path: target, Edits: [{ Target: "a", Replacement: "b" }] }) as any,
    )
    expect(outcome).toEqual({ outcome: "selected", optionId: "allow" })
    expect(asked[0]).toMatchObject({ action: "edit", resources: ["e.ts"], save: ["*"] })
    expect((asked[0].metadata.files as { patch: string }[])[0].patch).toContain("-a\n+b")
    expect(asked[0].metadata.input).toEqual({ path: "e.ts", oldString: "a", newString: "b" })
  })

  test("a project opened through a symlink: agy's resolved path still counts as inside it (seen on macOS /tmp)", async () => {
    const real = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agy-real-")))
    const link = `${real}-link`
    fs.symlinkSync(real, link)
    try {
      const asked: PermissionAssertInput[] = []
      await decidePermission(
        { assert: async (input) => void asked.push(input), preview: async () => undefined },
        { sessionID: "s", agent: "build", cwd: link },
        params({ Path: path.join(real, "f.ts") }) as any,
      )
      expect(asked[0]).toMatchObject({ resources: ["f.ts"], save: ["*"] })
    } finally {
      fs.rmSync(link, { force: true })
      fs.rmSync(real, { recursive: true, force: true })
    }
  })

  test("a preview that throws is left out and the request still goes to OpenCode", async () => {
    const asked: PermissionAssertInput[] = []
    await decidePermission(
      {
        assert: async (input) => void asked.push(input),
        preview: async () => {
          throw new Error("boom")
        },
      },
      { sessionID: "s", agent: "build", cwd: dir },
      params({ Path: path.join(dir, "e.ts"), Edits: [] }) as any,
    )
    expect(asked).toHaveLength(1)
    expect(asked[0].metadata.files).toBeUndefined()
  })
})
