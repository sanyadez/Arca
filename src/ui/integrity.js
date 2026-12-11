// What a check found, shared by the Snapshots and Repositories pages: reasons, problem labels, the forget dialog
// for an unreadable snapshot file.
import { api, bytes, h, ht, icon, modal, t, tn, toast, toastError } from "./lib.js";

export const short = (id) => (id ?? "").slice(0, 8);

/** How much of the repository a check read. */
export function checkMode(readData) {
  if (!readData) return t("Quick");
  if (readData >= 1) return t("Read all");
  return t("Read {pct}%", { pct: Math.round(readData * 100) });
}

/** The reason an unreadable snapshot file was given by the server, in words: {title, detail, short}. */
export function reasonText(u) {
  const r = u.reason ?? "";
  if (u.wrongKey || /does not decrypt/.test(r))
    return { title: t("The snapshot file does not decrypt"), detail: t("The file is intact but does not decrypt with this repository's key."), short: t("does not decrypt") };
  if (/is empty/.test(r)) return { title: t("The snapshot file is empty"), detail: t("The file is empty (0 bytes)."), short: t("the file is empty") };
  const size = u.size ?? Number(/\((\d+) bytes/.exec(r)?.[1] ?? NaN);
  const zeros = /all zeros/.test(r);
  const sz = Number.isFinite(size) ? bytes(size) : "";
  return {
    title: t("The snapshot file is damaged"),
    detail: zeros ? t("The contents are damaged: {size}, all zeros, sha256 does not match the name.", { size: sz }) : t("The contents are damaged: {size}, sha256 does not match the name.", { size: sz }),
    short: t("the file is damaged"),
    mono: [sz, zeros ? t("all zeros") : "", t("sha256 does not match the name")].filter(Boolean).join(" · "),
  };
}

export const PROBLEM = {
  "snapshot-unreadable": () => t("Snapshot unreadable"),
  "pack-missing": () => t("Pack missing"),
  "pack-damaged": () => t("Pack damaged"),
  "pack-header-mismatch": () => t("Pack header mismatch"),
  "blob-auth-failed": () => t("Blob fails authentication"),
  "blob-not-in-index": () => t("Data not in the index"),
  "tree-unreadable": () => t("Folder listing unreadable"),
  "pack-unreferenced": () => t("Pack not in the index"),
};

/** One line on why a snapshot loses files: "pack 9b41e07c22af is gone from usb-cold". */
export function damageWhy(d, repo) {
  const p = (d.pack ?? "").slice(0, 12);
  switch (d.kind) {
    case "pack-missing":
      return t("pack {pack} is gone from {repo}", { pack: p, repo });
    case "pack-damaged":
    case "pack-header-mismatch":
      return t("pack {pack} is damaged", { pack: p });
    case "blob-auth-failed":
      return t("a block in pack {pack} fails authentication", { pack: p });
    case "tree-unreadable":
      return t("a folder listing cannot be read");
    default:
      return t("its data is not in the index");
  }
}

/** Who did something, from a run trigger or forget author ("api:admin" → "admin"). */
export const who = (by) => (by ?? "").split(":").pop();

/**
 * Forget one unreadable snapshot file (mockups: confirm with the word, info for a key that does not match).
 * Resolves true when it was forgotten.
 */
export async function forgetUnreadable(u) {
  const r = reasonText(u);
  const ok = await modal({
    title: t("Forget unreadable snapshot?"),
    body: h`<dl class="kv fu-info"><dt>${t("Snapshot")}</dt><dd class="mono">${short(u.id)}</dd><dt>${t("Repository")}</dt><dd class="mono">${u.repo}</dd>
        <dt>${t("File")}</dt><dd class="mono">snapshots/${u.id.slice(0, 8)}…</dd><dt>${t("Problem")}</dt><dd>${r.detail}</dd>
        <dt>${t("Source, time")}</dt><dd>${t("Unknown: they are stored inside the file.")}</dd></dl>
      ${u.wrongKey ? h`<div class="notice info">${icon("info")}<div>${t("The file itself is intact: this may be a snapshot made with another password. Check Passwords on the Repositories page before you forget it.")}</div></div>` : ""}
      <p class="muted" style="margin:0">${t("Forget deletes only this snapshot file. Other snapshots stay. Data that only this snapshot used is freed at the next prune of {repo}.", { repo: u.repo })}</p>
      <div class="notice warn">${icon("triangle-alert")}<div>${t("You cannot undo this.")}</div></div>
      <div class="field"><label for="confirm-word">${ht("Type {word} to confirm", { word: h`<b class="mono">forget</b>` })}</label><input class="input mono big" id="confirm-word" autocomplete="off" /></div>`,
    actions: [{ label: t("Forget snapshot"), kind: "danger", icon: "trash-2", value: true }],
    onMount: (m) => {
      m.classList.add("bs");
      const btn = m.querySelector(".m-foot .btn.danger");
      btn.disabled = true;
      m.querySelector("#confirm-word").addEventListener("input", (e) => (btn.disabled = e.target.value.trim() !== "forget"));
      m.querySelector("#confirm-word").focus();
    },
  });
  if (!ok) return false;
  try {
    await api(`/api/repos/${encodeURIComponent(u.repo)}/forget`, { method: "POST", body: { ids: [u.id] } });
    toast(t("Snapshot {id} forgotten", { id: short(u.id) }), "ok");
    return true;
  } catch (e) {
    toastError(e);
    return false;
  }
}

/** "1 snapshot cannot be read, 3 snapshots have damaged files" for a repository's marks. */
export function marksTitle(repo, m) {
  const parts = [];
  if (m.unreadable.length) parts.push(tn("{n} snapshot cannot be read", "{n} snapshots cannot be read", m.unreadable.length));
  const dmg = Object.keys(m.damaged).length;
  if (dmg) parts.push(tn("{n} snapshot has damaged files", "{n} snapshots have damaged files", dmg));
  if (!parts.length) parts.push(tn("the last check found {n} error", "the last check found {n} errors", m.errors));
  return `${repo}: ${parts.join(", ")}`;
}
