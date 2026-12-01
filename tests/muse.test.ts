import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { accountIdSchema, GatewayError } from "../src/contracts";
import { createMuseAdapter } from "../src/providers/muse";
import { fileBlock, resolveSourceUrl } from "../src/providers/muse/engine";

const accountA = accountIdSchema.parse("11111111-1111-4111-8111-111111111111");
const accountB = accountIdSchema.parse("22222222-2222-4222-8222-222222222222");
const png = Uint8Array.from(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==", "base64"));
/** A different, valid PNG used as an uploaded reference, so returning it is distinguishable from the generated result. */
const referencePng = Uint8Array.from(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEklEQVR4nGP8z8DwnwEJMCJzADxmBAHdI2kgAAAAAElFTkSuQmCC", "base64"));
const html = `<!doctype html><html><body>
<div role="button" aria-label="Message Send" data-hatch-composer-chrome="true" style="width:100%">
<input type="file" multiple class="sr-only">
<textarea></textarea><button aria-label="Send" disabled>Send</button></div>
<main role="log" aria-label="Chat messages"></main>
<script>
  const input = document.querySelector("textarea");
  const button = document.querySelector('button[aria-label="Send"]');
  const composer = document.querySelector('[data-hatch-composer-chrome="true"]');
  // Like the live composer: an attachment alone enables Send, but not while any attachment is still uploading.
  let uploading = 0;
  const refresh = () => {
    const attached = composer.querySelectorAll('img[src^="blob:"]').length;
    button.disabled = (!input.value && attached === 0) || uploading > 0;
  };
  input.addEventListener("input", refresh);
  document.querySelector('input[type="file"]').addEventListener("change", async (event) => {
    uploading += event.target.files.length; refresh();
    for (const file of event.target.files) {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const response = await fetch("/upload", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: file.name, b64: btoa(String.fromCharCode(...bytes)) }),
      });
      if (!response.ok) continue;
      // The preview reuses the chat's attachment card, so only its place in the composer marks it as the user's own.
      const card = document.createElement("div");
      card.dataset.testid = "hatch-chat-attachment-presentation-composer";
      const preview = document.createElement("img");
      preview.src = URL.createObjectURL(file);
      const remove = document.createElement("button");
      remove.setAttribute("aria-label", "Remove attachment");
      card.append(preview, remove);
      composer.append(card);
      uploading -= 1; refresh();
    }
  });
  button.addEventListener("click", () => {
    // On send, the composer swaps each local blob: preview for the hosted copy, so its URL is not the one seen before.
    composer.querySelectorAll('img[src^="blob:"]').forEach((preview, index) => {
      queueMicrotask(() => { preview.src = "/media/reference.png?n=" + index; });
    });
    fetch("/api/sent", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: input.value, previews: document.querySelectorAll('[data-hatch-composer-chrome="true"] img[src^="blob:"]').length }),
    });
    document.querySelector("main").innerHTML =
      '<div class="hatch-chat-groupable-bubble chat-user-bubble" data-message-item="true" data-message-role="user"></div>' +
      '<button aria-label="Stop">Stop</button>' +
      '<div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg"></div>';
    document.querySelector(".chat-user-bubble").textContent = input.value;
    if (input.value === "disconnect") {
      location.href = "/gone";
      return;
    }
    if (input.value === "once") {
      if (!localStorage.getItem("dots2api-attempted")) {
        localStorage.setItem("dots2api-attempted", "1");
        location.href = "/gone";
        return;
      }
    }
    if (input.value === "partial") document.querySelector('[aria-label="Stop"]').remove();
    // Like the live agent side panel: a background task keeps its own Stop control after the reply finishes.
    if (input.value.startsWith("busy")) document.body.insertAdjacentHTML("beforeend", '<aside><button aria-label="Stop task">Stop task</button></aside>');
    queueMicrotask(() => {
      const agent = document.querySelector(".hatch-agent-bubble-bg");
      if (input.value.startsWith("draw")) {
        agent.innerHTML = '<div data-testid="hatch-chat-attachment-presentation-1"><img src="/media/result.png"></div>';
      } else if (input.value.startsWith("video")) {
        agent.innerHTML = '<div data-testid="hatch-chat-attachment-presentation-video"><video src="/media/result.mp4" poster="/media/result.png"></video></div>';
      } else if (input.value.startsWith("late")) {
        // The text lands and Stop goes away before the picture mounts in the bubble.
        agent.textContent = "Here it is.";
        setTimeout(() => agent.insertAdjacentHTML("beforeend", '<img src="/media/result.png">'), 1000);
      } else if (input.value.startsWith("say")) {
        agent.innerHTML = "<p>First line.</p><p>Second line.</p>";
      } else if (input.value.startsWith("source")) {
        // Like the live page: the chip is a redirect link in its own assistant item, after a dangling label.
        agent.textContent = "Sunny. \\uCD9C\\uCC98:";
        document.querySelector("main").insertAdjacentHTML("beforeend", '<div data-message-item="true" data-message-role="assistant"><a href="https://l.meta.ai/?u=' + encodeURIComponent("https://example.com/weather?id=1\\u3010123\\u2020L1-L2\\u3011") + '&h=x">chip</a></div>');
      } else if (input.value.startsWith("file")) {
        // Like the live page: a file card whose icon is an image, opening a viewer whose menu downloads the real file.
        agent.textContent = "Made it.";
        document.querySelector("main").insertAdjacentHTML("beforeend", '<div data-message-item="true" data-message-role="assistant"><div data-testid="hatch-chat-attachment-presentation-file"><span data-testid="hatch-chat-file-card-aa" role="button" id="card"><img src="/media/result.png"><span title="memo.md">memo.md</span></span></div></div>');
        document.getElementById("card").addEventListener("click", () => {
          document.body.insertAdjacentHTML("beforeend", '<div id="panel"><button aria-label="More actions" id="more">m</button><button aria-label="Close" id="close">x</button></div>');
          document.getElementById("close").addEventListener("click", () => document.getElementById("panel").remove());
          document.getElementById("more").addEventListener("click", () => {
            document.body.insertAdjacentHTML("beforeend", '<div role="menu"><div role="menuitem">Copy</div><div role="menuitem" id="dl">Download</div><div role="menuitem">Download as PDF</div></div>');
            document.getElementById("dl").addEventListener("click", () => {
              const link = document.createElement("a");
              const filename = input.value.includes("binary") ? "archive.bin" : input.value.includes("pdf") ? "report.pdf" : "memo.md";
              link.href = "/file/" + filename;
              link.download = filename; document.body.append(link); link.click();
            });
          });
        });
      } else {
        agent.textContent = "A complete answer";
      }
      document.querySelector('[aria-label="Stop"]')?.remove();
      history.replaceState(null, "", "/thread/synthetic-123");
    });
  });
</script></body></html>`;

describe("Muse browser adapter", () => {
  let dataDir: string;
  let server: ReturnType<typeof Bun.serve>;
  let adapter: ReturnType<typeof createMuseAdapter>;
  /** Records what the synthetic editor page uploaded and submitted, and lets one test refuse the upload. */
  const uploaded: { readonly name: string; readonly b64: string }[] = [];
  const sent: { readonly prompt: string; readonly previews: number }[] = [];
  let uploadStatus = 200;

  beforeAll(async () => {
    dataDir = await mkdtemp(join(tmpdir(), "dots2api-muse-"));
    server = Bun.serve({
      port: 0,
      async fetch(request) {
        const path = new URL(request.url).pathname;
        if (path === "/api/session") {
          return Response.json({ status: request.headers.get("cookie")?.includes("hatch_sess=valid") ? "assigned" : "anonymous" });
        }
        if (path === "/media/result.png") return new Response(png, { headers: { "content-type": "image/png" } });
        if (path === "/media/result.mp4") return new Response(Uint8Array.from([0, 0, 0, 20, 102, 116, 121, 112, 105, 115, 111, 109]), { headers: { "content-type": "video/mp4" } });
        if (path === "/file/memo.md") {
          return new Response("# Memo\n\uD55C\uAE00", { headers: { "content-type": "application/octet-stream", "content-disposition": 'attachment; filename="memo.md"' } });
        }
        if (path === "/file/archive.bin") return new Response(new Uint8Array(2 * 1024 * 1024 + 1).fill(255), {
          headers: { "content-type": "application/octet-stream", "content-disposition": 'attachment; filename="archive.bin"' },
        });
        if (path === "/file/report.pdf") return new Response(Uint8Array.from([37, 80, 68, 70, 45, 255]), {
          headers: { "content-type": "application/pdf", "content-disposition": 'attachment; filename="report.pdf"' },
        });
        // The hosted copy of an uploaded reference; any job that returns these bytes returned the user's own upload.
        if (path === "/media/reference.png") return new Response(referencePng, { headers: { "content-type": "image/png" } });
        if (path === "/upload") {
          if (uploadStatus !== 200) return new Response("no", { status: uploadStatus });
          uploaded.push(await request.json());
          return Response.json({ ok: true });
        }
        // Telemetry answers 200 no matter what happens to an upload, so it must never count as an upload signal.
        if (path === "/api/falco") return Response.json({ ok: true });
        if (path === "/api/sent") {
          sent.push(await request.json());
          return Response.json({ ok: true });
        }
        if (path === "/thread/new") return new Response(html, { headers: { "content-type": "text/html" } });
        return new Response("gone", { headers: { "content-type": "text/html" } });
      },
    });
    adapter = createMuseAdapter(`http://localhost:${server.port}`, 1_000);
  });

  afterAll(async () => {
    server.stop(true);
    await rm(dataDir, { recursive: true, force: true });
  });

  it("confirms chat and assigned session when cookies are imported", async () => {
    // Given an account with explicitly supplied Muse cookies.
    const context = { accountId: accountA, dataDir, signal: new AbortController().signal };
    // When checking the account.
    await adapter.check({ cookieHeader: "hatch_sess=valid; hatch_gw=example" }, context);
    // Then a second authenticated check works from the saved profile alone.
    await expect(adapter.check({}, context)).resolves.toHaveProperty("detail");
  }, 60_000);

  it("does not treat a chat page with HTTP 200 as authenticated", async () => {
    // Given a separate account with no imported cookies or profile.
    const context = { accountId: accountB, dataDir, signal: new AbortController().signal };
    // When checking it.
    const result = adapter.check({}, context);
    // Then a visible chat field alone cannot make it ready.
    await expect(result).rejects.toMatchObject({ code: "muse_auth", status: 401 });
  }, 60_000);

  it("uses the account profile and waits for explicit generation completion", async () => {
    // Given account A's saved profile from an explicit cookie import.
    const context = { accountId: accountA, dataDir, signal: new AbortController().signal };
    await adapter.check({ cookieHeader: "hatch_sess=valid" }, context);
    // When running a fresh thread without re-importing credentials.
    const result = await adapter.run({}, "hello", context);
    // Then only the completed assistant message and thread ID are returned, with no image.
    expect(result).toEqual({ text: "A complete answer", remoteId: "synthetic-123" });
  }, 60_000);

  it("declares chat support and returns the agent's text bubble as the reply", async () => {
    // Given a signed-in account and an adapter that serves muse-agent.
    const context = { accountId: accountA, dataDir, signal: new AbortController().signal };
    await adapter.check({ cookieHeader: "hatch_sess=valid" }, context);
    expect(adapter.info.capabilities.chat).toBe(true);
    // When the agent answers with a two-paragraph text bubble.
    const result = await adapter.run({}, "say two lines", context);
    // Then the whole bubble text is the reply and no image is attached.
    expect(result.text).toBe("First line.\n\nSecond line.");
    expect(result.images).toBeUndefined();
  }, 60_000);

  it("returns a generated image's bytes and size, not an uploaded or historical one", async () => {
    // Given a signed-in account whose turn produces a new attachment.
    const context = { accountId: accountA, dataDir, signal: new AbortController().signal };
    await adapter.check({ cookieHeader: "hatch_sess=valid" }, context);
    // When asking Muse to draw.
    const result = await adapter.run({}, "draw a red dot", context);
    // Then the attachment's real bytes come back as a PNG with its observed size.
    expect(result.remoteId).toBe("synthetic-123");
    expect(result.images).toHaveLength(1);
    expect(result.images?.[0]?.mime).toBe("image/png");
    expect(result.images?.[0]?.width).toBe(1);
    expect(result.images?.[0]?.height).toBe(1);
    expect(Buffer.from(result.images?.[0]?.data ?? []).equals(Buffer.from(png))).toBe(true);
  }, 60_000);

  it("still returns an image that mounts shortly after the reply completes", async () => {
    // Given a signed-in account whose answer text completes about a second before its picture appears.
    const context = { accountId: accountA, dataDir, signal: new AbortController().signal };
    await adapter.check({ cookieHeader: "hatch_sess=valid" }, context);
    // When the turn finishes with no attachment card yet.
    const result = await adapter.run({}, "late picture", context);
    // Then the late picture is still collected with the text.
    expect(result.text).toBe("Here it is.");
    expect(result.images).toHaveLength(1);
    expect(Buffer.from(result.images?.[0]?.data ?? []).equals(Buffer.from(png))).toBe(true);
  }, 60_000);

  it("returns generated video bytes rather than its poster image", async () => {
    const context = { accountId: accountA, dataDir, signal: new AbortController().signal };
    await adapter.check({ cookieHeader: "hatch_sess=valid" }, context);
    const result = await adapter.run({}, "video result", context);
    expect(result.images).toBeUndefined();
    expect(result.files).toEqual([{
      name: "video-1.mp4", mime: "video/mp4",
      data: Uint8Array.from([0, 0, 0, 20, 102, 116, 121, 112, 105, 115, 111, 109]),
    }]);
  }, 60_000);

  it("appends the real address behind a source chip and drops the dangling label", async () => {
    // Given a signed-in account whose answer ends in "출처:" with the chip's link in a separate assistant item.
    const context = { accountId: accountA, dataDir, signal: new AbortController().signal };
    await adapter.check({ cookieHeader: "hatch_sess=valid" }, context);
    // When the agent answers.
    const result = await adapter.run({}, "source please", context);
    // Then the reply carries the unwrapped address, without the redirect or the citation marker.
    expect(result.text).toBe("Sunny.\n\n출처: https://example.com/weather?id=1");
  }, 60_000);

  it("returns an attached file's real content instead of its icon as a picture", async () => {
    // Given a signed-in account whose answer attaches a file card with an image icon.
    const context = { accountId: accountA, dataDir, signal: new AbortController().signal };
    await adapter.check({ cookieHeader: "hatch_sess=valid" }, context);
    // When the agent answers.
    const result = await adapter.run({}, "file please", context);
    // Then no image is reported and the downloaded file travels in the reply.
    expect(result.images).toBeUndefined();
    expect(result.text).toBe('Made it.\n\n[[file name="memo.md" encoding="utf8"]]\n# Memo\n\uD55C\uAE00\n[[/file]]');
  }, 60_000);

  it("returns an attached binary larger than the old inline block limit", async () => {
    const context = { accountId: accountA, dataDir, signal: new AbortController().signal };
    await adapter.check({ cookieHeader: "hatch_sess=valid" }, context);
    const result = await adapter.run({}, "file binary", context);
    expect(result.images).toBeUndefined();
    expect(result.files?.[0]?.name).toBe("archive.bin");
    expect(result.files?.[0]?.mime).toBe("application/octet-stream");
    expect(result.files?.[0]?.data).toEqual(new Uint8Array(2 * 1024 * 1024 + 1).fill(255));
  }, 60_000);

  it("preserves the MIME type of a downloaded PDF attachment", async () => {
    const context = { accountId: accountA, dataDir, signal: new AbortController().signal };
    await adapter.check({ cookieHeader: "hatch_sess=valid" }, context);
    const result = await adapter.run({}, "file pdf", context);
    expect(result.files).toEqual([{
      name: "report.pdf", mime: "application/pdf", data: Uint8Array.from([37, 80, 68, 70, 45, 255]),
    }]);
  }, 60_000);

  it("uploads reference images through the composer before the prompt is sent", async () => {
    // Given a signed-in account and two reference images.
    uploaded.length = 0; sent.length = 0; uploadStatus = 200;
    const context = { accountId: accountA, dataDir, signal: new AbortController().signal };
    await adapter.check({ cookieHeader: "hatch_sess=valid" }, context);
    const references = [{ mime: "image/png" as const, data: png }, { mime: "image/png" as const, data: png }];
    // When an edit runs with them.
    const result = await adapter.run({}, "make it blue", { ...context, referenceImages: references });
    // Then Muse received each file's real bytes, and the prompt was sent only after both previews existed.
    expect(uploaded).toEqual([
      { name: "reference-1.png", b64: Buffer.from(png).toString("base64") },
      { name: "reference-2.png", b64: Buffer.from(png).toString("base64") },
    ]);
    expect(sent).toEqual([{ prompt: "make it blue", previews: 2 }]);
    // And the references are not reported back as the job's own result.
    expect(result.text).toBe("A complete answer");
    expect(result.images).toBeUndefined();
  }, 90_000);

  it("returns only the generated image of an edit, never the reference still shown in the composer", async () => {
    // Given a signed-in account, a reference with its own bytes, and a turn that produces a new image.
    uploaded.length = 0; sent.length = 0; uploadStatus = 200;
    const context = { accountId: accountA, dataDir, signal: new AbortController().signal };
    await adapter.check({ cookieHeader: "hatch_sess=valid" }, context);
    // When the edit draws.
    const result = await adapter.run({}, "draw it blue", { ...context, referenceImages: [{ mime: "image/png", data: referencePng }] });
    // Then the one image returned is the generated result, not the uploaded reference.
    expect(uploaded).toHaveLength(1);
    expect(result.images).toHaveLength(1);
    expect(Buffer.from(result.images?.[0]?.data ?? []).equals(Buffer.from(png))).toBe(true);
    expect(Buffer.from(result.images?.[0]?.data ?? []).equals(Buffer.from(referencePng))).toBe(false);
  }, 90_000);

  it("fails the job without sending when Muse rejects a reference upload", async () => {
    // Given a signed-in account whose upload endpoint refuses the bytes, while telemetry still answers 200.
    uploaded.length = 0; sent.length = 0; uploadStatus = 500;
    const context = { accountId: accountA, dataDir, signal: new AbortController().signal };
    await adapter.check({ cookieHeader: "hatch_sess=valid" }, context);
    const references = [{ mime: "image/png" as const, data: png }, { mime: "image/png" as const, data: png }];
    // When an edit runs with a reference.
    const failure = await adapter.run({}, "edit", { ...context, referenceImages: references })
      .then(() => null, (error: unknown) => error);
    // Then the job fails with a typed attachment error instead of editing without the reference.
    expect(failure).toMatchObject({ code: "muse_attachment", status: 502, uncertain: false });
    expect(uploaded).toEqual([]);
    expect(sent).toEqual([]);
    uploadStatus = 200;
  }, 90_000);

  it("marks a lost acknowledgement after submission uncertain", async () => {
    // Given a signed-in account whose page navigates away on send.
    const context = { accountId: accountA, dataDir, signal: new AbortController().signal };
    await adapter.check({ cookieHeader: "hatch_sess=valid" }, context);
    // When the submission loses its completion signal.
    const result = adapter.run({}, "disconnect", context);
    // Then it cannot report a successful partial answer, and it names the cause and the page it happened on.
    const failure = await result.then(() => null, (error: unknown) => error);
    expect(failure).toMatchObject({ uncertain: true });
    expect((failure as Error).message).toContain("left the chat thread");
    expect((failure as Error).message).toContain("/gone");
  }, 90_000);

  it("re-verifies the session and retries once when an attempt is uncertain", async () => {
    // Given a signed-in account whose first submission loses its completion signal and whose page recovers afterwards.
    const context = { accountId: accountA, dataDir, signal: new AbortController().signal };
    await adapter.check({ cookieHeader: "hatch_sess=valid" }, context);
    // When the job is submitted.
    const result = await adapter.run({}, "once", context);
    // Then the retry delivers the answer and the record says a retry happened instead of hiding it.
    expect(result.remoteId).toBe("synthetic-123");
    expect(result.text).toContain("[dots2api]");
    expect(result.text).toContain("retried once");
  }, 90_000);

  it("completes a reply while a side-panel background task keeps its Stop task control", async () => {
    // Given a signed-in account whose agent panel shows a still-running background task.
    const context = { accountId: accountA, dataDir, signal: new AbortController().signal };
    await adapter.check({ cookieHeader: "hatch_sess=valid" }, context);
    // When a chat reply finishes while that task's Stop task button stays on the page.
    const result = await adapter.run({}, "busy side task", context);
    // Then the reply is confirmed from the composer's own Stop transition.
    expect(result.text).toContain("A complete answer");
  }, 90_000);

  it("never returns partial text without a confirmed completion transition", async () => {
    // Given an authenticated thread with text but no observed Stop transition.
    const context = { accountId: accountA, dataDir, signal: new AbortController().signal };
    const bounded = createMuseAdapter(`http://localhost:${server.port}`, 500);
    await bounded.check({ cookieHeader: "hatch_sess=valid" }, context);
    // When completion remains unconfirmed through the bounded wait.
    const result = bounded.run({}, "partial", context);
    // Then the reply is uncertain rather than successful.
    await expect(result).rejects.toMatchObject({ code: "muse_uncertain", uncertain: true });
  }, 60_000);

  it("rejects malformed cookie imports without exposing their contents", () => {
    // Given a malformed cookie JSON string.
    // When configuration is parsed.
    // Then a typed failure does not reflect the input.
    expect(() => adapter.validate({ cookieJson: "{private-value" })).toThrow(GatewayError);
  });
});

// A thread page whose side-chat list holds the open thread plus another; deleting removes exactly the confirmed row.
const threadsHtml = `<!doctype html><html><body>
<nav>
  <div data-testid="hatch-thread-row" role="button" data-title="Older chat">Older chat
    <button aria-label="More thread actions">⋯</button></div>
  <div data-testid="hatch-thread-row" role="button" data-title="Current">Current
    <button aria-label="More thread actions">⋯</button></div>
</nav>
<div role="button" aria-label="Message Send"><textarea></textarea><button aria-label="Send" disabled>Send</button></div>
<main role="log" aria-label="Chat messages"></main>
<script>
  const input = document.querySelector("textarea");
  const send = document.querySelector('[aria-label="Send"]');
  input.addEventListener("input", () => { send.disabled = !input.value; });
  send.addEventListener("click", () => {
    document.querySelector("main").innerHTML =
      '<div class="hatch-chat-groupable-bubble chat-user-bubble">u</div><button aria-label="Stop">Stop</button>' +
      '<div class="hatch-chat-groupable-bubble hatch-agent-bubble-bg"></div>';
    queueMicrotask(() => {
      document.querySelector(".hatch-agent-bubble-bg").textContent = "Done";
      document.querySelector('[aria-label="Stop"]').remove();
      history.replaceState(null, "", "/thread/side-1");
      if (!input.value.includes("unmarked")) document.querySelector('[data-title="Current"]').setAttribute("aria-current", "page");
      if (input.value.includes("collapsed")) collapseThreads();
    });
  });
  let target = null;
  document.querySelectorAll('[aria-label="More thread actions"]').forEach((more) => more.addEventListener("click", () => {
    target = more.closest('[data-testid="hatch-thread-row"]');
    document.body.insertAdjacentHTML("beforeend", '<div role="menu"><div role="menuitem">Pin</div><div role="menuitem" id="del">Delete</div></div>');
    document.getElementById("del").addEventListener("click", () => {
      document.querySelector('[role="menu"]').remove();
      document.body.insertAdjacentHTML("beforeend", '<div role="dialog"><p>Delete side chat?</p><button>Cancel</button><button id="ok">Delete</button></div>');
      document.getElementById("ok").addEventListener("click", () => {
        // Synchronous, so the server has recorded the deletion before the dialog closes and the browser can shut down.
        const record = new XMLHttpRequest();
        record.open("POST", "/deleted/" + encodeURIComponent(target.dataset.title), false);
        record.send();
        target.remove();
        document.querySelector('[role="dialog"]').remove();
      });
    });
  }));
  // Muse unmounts all rows while its side-chat panel is closed.
  const rows = [...document.querySelectorAll('[data-testid="hatch-thread-row"]')];
  function collapseThreads() {
    rows.forEach((row) => row.remove());
    const switcher = document.createElement("button");
    switcher.dataset.testid = "hatch-chat-switcher-trigger";
    switcher.textContent = "Open chats";
    switcher.addEventListener("click", () => {
      document.querySelector("nav").append(...rows);
      switcher.remove();
    });
    document.body.append(switcher);
  }
  if (location.pathname !== "/thread/new") {
    if (!location.pathname.includes("unmarked")) rows[1].setAttribute("aria-current", "page");
    if (location.pathname.includes("ambiguous")) rows[0].setAttribute("aria-current", "page");
    if (location.pathname.includes("collapsed")) collapseThreads();
  }
</script></body></html>`;

describe("Muse reply helpers", () => {
  it("unwraps l.meta.ai redirects, cuts the citation marker and keeps only web addresses", () => {
    const wrapped = (target: string) => `https://l.meta.ai/?u=${encodeURIComponent(target)}&h=abc`;
    expect(resolveSourceUrl(wrapped("https://example.com/a?x=1\u3010853\u2020L32-L38\u3011"))).toBe("https://example.com/a?x=1");
    expect(resolveSourceUrl("https://example.org/direct")).toBe("https://example.org/direct");
    expect(resolveSourceUrl(wrapped("javascript:alert(1)"))).toBeNull();
    expect(resolveSourceUrl("https://l.meta.ai/?h=abc")).toBeNull();
  });

  it("sends text files as utf8 and anything else as base64", () => {
    expect(fileBlock('a"b.md', new TextEncoder().encode("hi"))).toBe('[[file name="a_b.md" encoding="utf8"]]\nhi\n[[/file]]');
    expect(fileBlock("x.bin", Uint8Array.from([0xff, 0xfe, 0x00]))).toBe('[[file name="x.bin" encoding="base64"]]\n//4A\n[[/file]]');
  });
});

describe("Muse side-chat pruning", () => {
  let dataDir: string;
  let server: ReturnType<typeof Bun.serve>;
  let adapter: ReturnType<typeof createMuseAdapter>;
  const deleted: string[] = [];
  const account = accountIdSchema.parse("44444444-4444-4444-8444-444444444444");
  /** The account's context switch, exactly as the gateway passes it to the adapter. */
  const context = (keepContext: boolean) => ({ accountId: account, dataDir, signal: new AbortController().signal, keepContext });

  beforeAll(async () => {
    dataDir = await mkdtemp(join(tmpdir(), "dots2api-muse-prune-"));
    server = Bun.serve({
      port: 0,
      fetch(request) {
        const path = new URL(request.url).pathname;
        if (path === "/api/session") return Response.json({ status: "assigned" });
        if (path.startsWith("/deleted/")) { deleted.push(decodeURIComponent(path.slice("/deleted/".length))); return new Response("ok"); }
        if (path === "/thread/gone") return Response.redirect(new URL("/thread/new", request.url));
        if (path === "/thread/redirected") return Response.redirect(new URL("/login", request.url));
        if (path.startsWith("/thread/") || path === "/login") return new Response(threadsHtml, { headers: { "content-type": "text/html" } });
        return new Response("gone", { headers: { "content-type": "text/html" } });
      },
    });
    adapter = createMuseAdapter(`http://localhost:${server.port}`, 2_000);
    await adapter.check({ cookieHeader: "hatch_sess=valid" }, context(true));
  });

  afterAll(async () => {
    delete process.env["DOTS2API_MUSE_PRUNE_THREADS"];
    server.stop(true);
    await rm(dataDir, { recursive: true, force: true });
  });

  it("keeps every side chat while the account keeps context", async () => {
    // Given an account that keeps context.
    deleted.length = 0;
    // When a job completes.
    const result = await adapter.run({}, "hello", context(true));
    // Then the job succeeds and nothing is deleted.
    expect(result).toEqual({ text: "Done", remoteId: "side-1" });
    expect(deleted).toEqual([]);
  }, 60_000);

  it("keeps side chats while context is on even if the retired environment flag is still set", async () => {
    // Given a host that still carries DOTS2API_MUSE_PRUNE_THREADS=1 from before the console switch existed.
    deleted.length = 0;
    process.env["DOTS2API_MUSE_PRUNE_THREADS"] = "1";
    const leftover = createMuseAdapter(`http://localhost:${server.port}`, 2_000);
    // When a job runs on an account that keeps context.
    const result = await leftover.run({}, "hello", context(true));
    delete process.env["DOTS2API_MUSE_PRUNE_THREADS"];
    // Then the switch wins: deletion cannot be undone, so nothing is deleted behind it.
    expect(result).toEqual({ text: "Done", remoteId: "side-1" });
    expect(deleted).toEqual([]);
  }, 60_000);

  it("deletes only the side chat this job opened when context is off", async () => {
    // Given an account whose context switch is off.
    deleted.length = 0;
    // When a job completes.
    const result = await adapter.run({}, "hello", context(false));
    // Then the result is unchanged and only the open thread's row was deleted, never the other chat.
    expect(result).toEqual({ text: "Done", remoteId: "side-1" });
    expect(deleted).toEqual(["Current"]);
  }, 60_000);

  it("deletes nothing when no row is marked as the open thread", async () => {
    // Given context off but Muse never marking which row is the open thread.
    deleted.length = 0;
    // When a job completes.
    const result = await adapter.run({}, "hello unmarked", context(false));
    // Then the job still succeeds and no row is guessed at.
    expect(result).toEqual({ text: "Done", remoteId: "side-1" });
    expect(deleted).toEqual([]);
  }, 60_000);

  it("prunes the completed job when the side-chat panel is collapsed", async () => {
    // Given a completed job whose current row is unmounted until Open chats is clicked.
    deleted.length = 0;
    const result = await adapter.run({}, "hello collapsed", context(false));
    expect(result).toEqual({ text: "Done", remoteId: "side-1" });
    expect(deleted).toEqual(["Current"]);
  }, 60_000);

  it.each([
    ["side-1", "deleted", undefined, ["Current"]],
    ["collapsed", "deleted", undefined, ["Current"]],
    ["ambiguous-collapsed", "failed", "row_count:2", []],
    ["unmarked-collapsed", "failed", "panel:TimeoutError", []],
    ["gone", "gone", undefined, []],
    ["redirected", "failed", "url_mismatch:/login", []],
    ["../invalid", "failed", "thread_id", []],
  ] as const)("sweeper deletion of %s returns %s at step %s without deleting another thread", async (threadId, outcome, step, expectedDeleted) => {
    // Given a local Muse page with the requested panel/selection or redirect state.
    deleted.length = 0;
    if (!adapter.deleteThread) throw new Error("Muse adapter must support thread deletion.");
    const result = await adapter.deleteThread({}, threadId, context(true));
    expect(result).toEqual(step ? { outcome, step } : { outcome });
    expect(deleted).toEqual([...expectedDeleted]);
    // The operator log names the outcome and the failed step, and nothing from the page or the credentials.
    const log = (await readFile(join(dataDir, "logs", "muse-worker.log"), "utf8")).trimEnd().split("\n").at(-1) ?? "";
    expect(log.replace(/^\S+ /, "").split(" | ")[0]).toBe(`op=delete outcome=${outcome}${step ? ` step=${step}` : ""}`);
  }, 60_000);
});

describe("Muse session self-heal", () => {
  let dataDir: string;
  let server: ReturnType<typeof Bun.serve>;
  let wakes = 0;
  let assigned = false;
  const account = accountIdSchema.parse("33333333-3333-4333-8333-333333333333");

  beforeAll(async () => {
    dataDir = await mkdtemp(join(tmpdir(), "dots2api-muse-heal-"));
    server = Bun.serve({
      port: 0,
      fetch(request) {
        const path = new URL(request.url).pathname;
        const authed = request.headers.get("cookie")?.includes("hatch_sess=valid") ?? false;
        if (path === "/api/session") {
          if (!authed) return Response.json({ status: "anonymous" });
          return Response.json(
            assigned ? { status: "assigned", vm_id: "vm-1", vm_state: "RUNNING" } : { status: "sleeping", vm_id: "vm-1", vm_state: "SLEEPING" },
            { headers: { "set-cookie": "hatch_vml=renewed; Path=/; HttpOnly" } },
          );
        }
        if (path === "/api/hatch/vm/wake" && request.method === "POST") { wakes++; assigned = true; return Response.json({ ok: true }); }
        if (path === "/thread/new") return new Response(html, { headers: { "content-type": "text/html" } });
        return new Response("gone", { headers: { "content-type": "text/html" } });
      },
    });
  });

  afterAll(async () => {
    server.stop(true);
    await rm(dataDir, { recursive: true, force: true });
  });

  it("wakes a slept workspace VM and persists the renewed session cookies", async () => {
    // Given an account whose session is unassigned because the workspace VM slept.
    assigned = false; wakes = 0;
    const heal = createMuseAdapter(`http://localhost:${server.port}`, 1_000);
    const captured: { credentials: Record<string, string> | null } = { credentials: null };
    const context = { accountId: account, dataDir, signal: new AbortController().signal, saveCredentials: (value: Record<string, string>) => { captured.credentials = value; } };
    // When checking the account.
    const result = await heal.check({ cookieHeader: "hatch_sess=valid" }, context);
    // Then the VM was woken, the session became assigned, and the renewed cookie is stored back.
    expect(result.detail).toContain("assigned");
    expect(wakes).toBe(1);
    expect(captured.credentials?.cookieHeader).toContain("hatch_vml=renewed");
  }, 60_000);

  it("requires a reconnect when the workspace can never be assigned", async () => {
    // Given an account whose workspace is permanently disabled.
    const disabled = Bun.serve({ port: 0, fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === "/api/session") return Response.json({ status: "sleeping", vm_id: "vm-1", vm_state: "DISABLED" });
      if (path === "/thread/new") return new Response(html, { headers: { "content-type": "text/html" } });
      return new Response("gone");
    } });
    const heal = createMuseAdapter(`http://localhost:${disabled.port}`, 1_000);
    const context = { accountId: account, dataDir, signal: new AbortController().signal };
    try {
      // When checking it, then it cannot report ready.
      await expect(heal.check({ cookieHeader: "hatch_sess=valid" }, context)).rejects.toMatchObject({ code: "muse_auth", status: 401 });
    } finally { disabled.stop(true); }
  }, 60_000);
});
