// The cursor codec and the page query, without a database.
import type { Tx } from "@partnersync/db";
import { describe, expect, it } from "vitest";
import { ApiError } from "../errors.js";
import { decodeCursor, encodeCursor, readAuditPage } from "./read.js";

const ID = "33333333-3333-4333-8333-333333333333";
const STAMP = "2026-12-30T10:00:00.123456Z";
const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64url");

describe("cursor", () => {
  it("round-trips and is opaque base64url", () => {
    const cursor = encodeCursor({ createdAt: STAMP, id: ID });
    expect(cursor).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(cursor).not.toContain(ID);
    expect(decodeCursor(cursor)).toEqual({ createdAt: STAMP, id: ID });
  });

  it.each([
    ["not base64url", "!!!"],
    ["empty parts", b64("|")],
    ["no separator", b64(`${STAMP}${ID}`)],
    ["a third part", b64(`${STAMP}|${ID}|x`)],
    ["a SQL fragment as the id", b64(`${STAMP}|${ID}' or '1'='1`)],
    ["a SQL fragment as the time", b64(`${STAMP}' or 1=1 --|${ID}`)],
    ["millisecond precision only", b64(`2026-12-30T10:00:00.123Z|${ID}`)],
    ["a time zone offset", b64(`2026-12-30T10:00:00.123456+05:30|${ID}`)],
    ["an impossible date", b64(`2026-13-45T10:00:00.123456Z|${ID}`)],
    ["an upper-case uuid", b64(`${STAMP}|AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA`)],
    ["a non-canonical encoding (padding)", `${b64(`${STAMP}|${ID}`)}==`],
    ["a different but decodable encoding", Buffer.from(`${STAMP}|${ID}`).toString("base64")],
  ])("refuses %s with 400", (_label, value) => {
    expect(() => decodeCursor(value)).toThrow(ApiError);
    try {
      decodeCursor(value);
    } catch (error) {
      expect((error as ApiError).status).toBe(400);
      expect((error as ApiError).code).toBe("bad_request");
    }
  });
});

describe("readAuditPage", () => {
  const row = (n: number) => ({
    id: ID.replace(/3/g, String(n)),
    action: "member.added",
    entity_type: "membership",
    entity_id: ID,
    actor_user_id: "u1",
    before: null,
    after: { role: "viewer" },
    created_at_text: `2026-12-30T10:00:0${n}.000001Z`,
  });
  const fake = (rows: unknown[]) => {
    const calls: { text: string; values: readonly unknown[] }[] = [];
    const tx = {
      query: async (text: string, values: readonly unknown[] = []) => {
        calls.push({ text, values });
        return { rows, rowCount: rows.length };
      },
    } as unknown as Tx;
    return { tx, calls };
  };

  it("asks for limit + 1 rows, filters by the organisation first and returns a cursor only when there is more", async () => {
    const { tx, calls } = fake([row(3), row(2), row(1)]);
    const page = await readAuditPage(tx, "org-from-context", { limit: 2, action: "member.added" });
    expect(calls[0]?.values).toEqual(["org-from-context", "member.added", null, null, null, 3]);
    expect(page.items.map((i) => i.createdAt)).toEqual([
      "2026-12-30T10:00:03.000001Z",
      "2026-12-30T10:00:02.000001Z",
    ]);
    expect(page.nextCursor).not.toBeNull();
    expect(decodeCursor(page.nextCursor ?? "")).toEqual({
      createdAt: "2026-12-30T10:00:02.000001Z",
      id: row(2).id,
    });
  });

  it("has no cursor on the last page and none for an empty log", async () => {
    expect(
      (await readAuditPage(fake([row(2), row(1)]).tx, "o", { limit: 2 })).nextCursor,
    ).toBeNull();
    expect(await readAuditPage(fake([]).tx, "o", { limit: 5 })).toEqual({
      items: [],
      nextCursor: null,
    });
  });

  it("passes a decoded cursor as typed parameters and refuses a bad one before any SQL", async () => {
    const { tx, calls } = fake([]);
    await readAuditPage(tx, "o", { limit: 1, cursor: encodeCursor({ createdAt: STAMP, id: ID }) });
    expect(calls[0]?.values.slice(3, 5)).toEqual([STAMP, ID]);
    expect(calls[0]?.text).toContain("$4::timestamptz");
    await expect(readAuditPage(tx, "o", { limit: 1, cursor: "garbage!" })).rejects.toThrow(
      ApiError,
    );
    expect(calls).toHaveLength(1);
  });
});
