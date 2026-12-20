import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import { GoogleDriveRestClient, type HttpRequest, type HttpResponse } from "../src/drive/drive-client.ts";
import { md5Hex } from "../src/core/md5.ts";

describe("md5Hex (pure JS RFC 1321)", () => {
  it("matches Node crypto MD5 for empty, ASCII, and Persian UTF-8 inputs", () => {
    for (const s of ["", "abc", "hello world", "سلام دنیا"]) {
      const bytes = new TextEncoder().encode(s);
      const expected = createHash("md5").update(bytes).digest("hex");
      assert.equal(md5Hex(bytes), expected);
    }
  });
});

describe("GoogleDriveRestClient resumable upload", () => {
  it("uses chunked resumable upload for files > 2 MB and handles 308 Resume Incomplete", async () => {
    const data = new Uint8Array(2 * 1024 * 1024 + 512);
    data.fill(65);
    const seen: string[] = [];

    const send = async (req: HttpRequest): Promise<HttpResponse> => {
      seen.push(`${req.method}:${req.url.includes("uploadType=resumable") ? "init" : "chunk"}`);
      if (req.method === "POST") {
        return {
          status: 200,
          headers: { location: "https://upload.example.test/session-1" },
          text: () => "",
          json: <T = unknown>() => ({} as T),
          arrayBuffer: () => new ArrayBuffer(0),
        };
      }
      const range = req.headers?.["Content-Range"] ?? "";
      if (range.startsWith("bytes 0-")) {
        return {
          status: 308,
          headers: { range: `bytes=0-${2 * 1024 * 1024 - 1}` },
          text: () => "",
          json: <T = unknown>() => ({} as T),
          arrayBuffer: () => new ArrayBuffer(0),
        };
      }
      const payload = {
        id: "big-file-1",
        name: "huge.svg",
        mimeType: "image/svg+xml",
        size: String(data.byteLength),
        modifiedTime: "2026-12-20T12:00:00Z",
      };
      return {
        status: 200,
        headers: {},
        text: () => JSON.stringify(payload),
        json: <T = unknown>() => payload as T,
        arrayBuffer: () => new ArrayBuffer(0),
      };
    };

    const client = new GoogleDriveRestClient({
      getAccessToken: async () => "fake-token",
      send,
    });
    const meta = await client.uploadNewFile("root-123", "huge.svg", data, "image/svg+xml");
    assert.equal(meta.id, "big-file-1");
    assert.equal(meta.size, data.byteLength);
    assert.deepEqual(seen, ["POST:init", "PUT:chunk", "PUT:chunk"]);
  });
});

describe("GoogleDriveRestClient pagination", () => {
  it("fetches all pages using nextPageToken without dropping files", async () => {
    const requests: HttpRequest[] = [];
    const send = async (req: HttpRequest): Promise<HttpResponse> => {
      requests.push(req);
      const isPage2 = req.url.includes("pageToken=tok-2");
      const payload = isPage2
        ? {
            files: [
              { id: "f2", name: "دو.md", mimeType: "text/markdown", size: "12", modifiedTime: "2026-12-20T08:00:00Z", parents: ["root-123"] },
            ],
          }
        : {
            nextPageToken: "tok-2",
            files: [
              { id: "f1", name: "یک.md", mimeType: "text/markdown", size: "10", modifiedTime: "2026-12-20T07:00:00Z", parents: ["root-123"] },
            ],
          };
      return {
        status: 200,
        text: () => JSON.stringify(payload),
        json: <T = unknown>() => payload as T,
        arrayBuffer: () => new ArrayBuffer(0),
      };
    };

    const client = new GoogleDriveRestClient({
      getAccessToken: async () => "fake-token",
      send,
    });
    const res = await client.listAllFiles("root-123");
    assert.equal(res.complete, true);
    assert.equal(res.files.length, 2);
    assert.equal(res.files[0]?.name, "یک.md");
    assert.equal(res.files[1]?.name, "دو.md");
    assert.equal(requests.length, 2);
  });
});
