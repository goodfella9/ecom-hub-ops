import type React from "react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { callFn, fetchFile, supabase } from "./supabase";

type Ticket = {
  id: string; ticket_no: number; store_key: string; status: string; subject: string; customer_name: string | null; customer_email: string | null;
  category: string | null; order_ref: string | null; snippet: string | null; last_message_at: string; last_from_customer: boolean;
  unread: boolean; in_spam: boolean; draft_actions: HubAction[]; action_log: { id: string; ok: boolean; result: string }[]; draft_body: string | null; draft_reason: string | null; note: string | null; priority: number;
  instruction: string | null; instruction_by: string | null; instruction_at: string | null;
};
type Attachment = { part_id: string; filename: string; mime: string; size: number; inline: boolean };
type Msg = { id: string; direction: "in" | "out"; from_addr: string; to_addr: string; sent_at: string; body_text: string; attachments: Attachment[] | null };
type Sync = { store_key: string; mailbox: string; last_sync_at: string | null; ok: boolean | null; detail: string | null };

// Tabs are organised by who has to act next, not by the raw ticket status.
const TABS = [
  { k: "you", label: "NEEDS YOU", st: ["awaiting_approval", "needs_you"] },
  { k: "claude", label: "CLAUDE IS ON IT", st: ["for_claude", "new"] },
  { k: "replied", label: "WAITING ON CUSTOMER", st: ["replied"] },
  { k: "done", label: "DONE", st: ["done"] },
];
const STATUS: Record<string, { label: string; col: string }> = {
  new: { label: "NEW", col: "#38d6ff" },
  needs_you: { label: "FLAGGED", col: "#ff8b78" },
  awaiting_approval: { label: "APPROVE", col: "#ffc24a" },
  for_claude: { label: "CLAUDE TO DO", col: "#b892ff" },
  replied: { label: "REPLIED", col: "#3ee08f" },
  done: { label: "DONE", col: "#7fa9bf" },
};
const STORE_NAME: Record<string, string> = { cmp: "Cover My Plate", mvp: "My MVP Card", arca: "Arca Gear" };
const ago = (iso: string) => {
  const m = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
  return m < 60 ? `${m}m` : m < 1440 ? `${Math.round(m / 60)}h` : `${Math.round(m / 1440)}d`;
};
const daysSince = (iso: string) => (Date.now() - new Date(iso).getTime()) / 86_400_000;
const waitText = (iso: string) => {
  const d = daysSince(iso);
  return d < 1 ? `${Math.max(1, Math.round(d * 24))} hr` : `${Math.round(d)} day${Math.round(d) === 1 ? "" : "s"}`;
};
const when = (iso: string) => new Date(iso).toLocaleString("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

// ---------- What kind of decision is this? ----------
const GROUPS = [
  { k: "remake", label: "REMAKES & RESHIPS" },
  { k: "money", label: "REFUNDS & MONEY" },
  { k: "other", label: "OTHER CALLS" },
];
function groupOf(t: Ticket): string {
  const types = (t.draft_actions ?? []).map((a) => a.type);
  const text = `${t.draft_reason ?? ""} ${t.note ?? ""}`.toLowerCase();
  if (types.includes("replacement") || /\b(remake|reprint|re-?ship|replacement)\b/.test(text)) return "remake";
  if (types.some((x) => ["refund_items", "cancel_refund", "upgrade_shipping", "invoice"].includes(x)) || /\b(refund|discount|chargeback|cancel)\b/.test(text)) return "money";
  return "other";
}
// One plain line for the list: the first sentence of Claude's reason or note.
function headline(t: Ticket): string {
  const src = (t.draft_reason || t.note || t.snippet || t.subject || "").replace(/\s+/g, " ").trim();
  const first = src.split(/(?<=[.!?])\s+(?=[A-Z("'])/)[0] ?? src;
  return first.length > 150 ? `${first.slice(0, 147)}…` : first;
}
const amountOf = (t: Ticket) => `${t.draft_reason ?? ""} ${t.note ?? ""}`.match(/\$\d[\d,]*(?:\.\d{2})?/)?.[0] ?? null;
// Emails forwarded from store notifications arrive full of blank lines; tidy them for reading.
const tidy = (s: string) => (s ?? "").replace(/[ \t\r‌ ]+\n/g, "\n").replace(/\n[ \t]+/g, "\n").replace(/\n{3,}/g, "\n\n").trim();

// Order numbers mentioned on a ticket (its actions, subject, Claude's reason and note), for links into Shopify admin.
function orderNames(t: Ticket, ticketNos: Set<string>): string[] {
  const out = new Set<string>();
  for (const a of t.draft_actions ?? []) if (a.order) out.add(String(a.order).replace(/^#/, "").trim().toUpperCase());
  const text = `${t.subject ?? ""}\n${t.draft_reason ?? ""}\n${t.note ?? ""}\n${t.draft_body ?? ""}\n${t.snippet ?? ""}`;
  if (t.store_key === "mvp") for (const m of text.matchAll(/\bMVP-?\s?(\d{4,5})\b/gi)) out.add(`MVP-${m[1]}`);
  else if (t.store_key === "arca") for (const m of text.matchAll(/\bAG\s?(\d{5})\b/gi)) out.add(`AG${m[1]}`);
  else {
    for (const m of text.matchAll(/(?:\border\s*(?:number\s*)?#?\s*|#)(\d{4,5})\b/gi)) out.add(m[1]!);
    if (t.order_ref && /^\d{4,5}$/.test(t.order_ref)) out.add(t.order_ref);
  }
  // "#48391" in a note is usually another ticket, not an order.
  return [...out].filter((n) => !ticketNos.has(n) && !/^0+$/.test(n)).slice(0, 4);
}

// A draft whose only blank is one clean [[CHOOSE: a || b]] becomes side-by-side option cards.
function parseChoice(raw: string): string[] | null {
  const m = raw.match(/^\[\[\s*CHOOSE(?: ONE)?\s*:\s*([\s\S]*)\]\]$/i);
  if (!m) return null;
  const parts = m[1].split("||").map((x) => x.trim());
  if (parts.length < 2 || parts.some((p) => /\[\[|\]\]/.test(p))) return null;
  return parts;
}
const fillChoice = (draft: string, raw: string, text: string) =>
  draft.replace(raw, text).replace(/\n{3,}/g, "\n\n").replace(/[ \t]+\n/g, "\n").trim();

export default function Inbox({ onCount }: { onCount: (n: number) => void }) {
  const [tickets, setTickets] = useState<Ticket[]>([]);
  const [sync, setSync] = useState<Sync[]>([]);
  const [domains, setDomains] = useState<Record<string, string>>({});
  useEffect(() => {
    supabase.from("stores").select("key,shopify_domain").then(({ data }) => setDomains(Object.fromEntries((data ?? []).map((r) => [r.key, r.shopify_domain]))));
  }, []);
  const [tab, setTab] = useState("you");
  const [counts, setCounts] = useState<Record<string, number>>({});
  const [store, setStore] = useState("all");
  const [showSystem, setShowSystem] = useState(false);
  const [systemCount, setSystemCount] = useState(0);
  const [sel, setSel] = useState<string | null>(null);
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState("");
  const [msg, setMsg] = useState("");
  const [flash, setFlash] = useState("");
  const [jump, setJump] = useState("");
  const [editing, setEditing] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const goTo = async (e: React.FormEvent) => {
    e.preventDefault();
    const n = Number(jump.replace(/\D/g, ""));
    if (!n) return;
    const { data } = await supabase.from("tickets").select("id,status,category").eq("ticket_no", n).maybeSingle();
    if (!data) { setFlash(`No ticket #${n}.`); return; }
    setStore("all"); setTab(TABS.find((t) => t.st.includes(data.status))?.k ?? "you");
    if (data.category === "notification") setShowSystem(true);
    setSel(data.id); setJump(""); setFlash("");
  };

  const load = useCallback(async () => {
    const st = TABS.find((f) => f.k === tab)!.st;
    // "Needs you" lists the longest-waiting customer first; the other tabs show the newest activity first.
    let q = supabase.from("tickets").select("*").in("status", st).limit(300);
    q = tab === "you" ? q.order("last_message_at", { ascending: true }) : q.order("priority").order("last_message_at", { ascending: false });
    if (store !== "all") q = q.eq("store_key", store);
    if (!showSystem) q = q.or("category.is.null,category.neq.notification");
    let sq = supabase.from("tickets").select("id", { count: "exact", head: true }).eq("category", "notification").in("status", st);
    if (store !== "all") sq = sq.eq("store_key", store);
    const tabCount = (statuses: string[]) => {
      let c = supabase.from("tickets").select("id", { count: "exact", head: true }).in("status", statuses).or("category.is.null,category.neq.notification");
      if (store !== "all") c = c.eq("store_key", store);
      return c;
    };
    const [{ data }, { data: s }, { count }, { count: sys }, ...tc] = await Promise.all([
      q, supabase.from("gmail_sync_state").select("*"),
      supabase.from("tickets").select("id", { count: "exact", head: true }).in("status", ["needs_you", "awaiting_approval"]),
      sq,
      ...TABS.filter((t) => t.k !== "done").map((t) => tabCount(t.st)),
    ]);
    setTickets(data ?? []); setSync(s ?? []); onCount(count ?? 0); setSystemCount(sys ?? 0);
    const next: Record<string, number> = {};
    TABS.filter((t) => t.k !== "done").forEach((t, i) => { next[t.k] = tc[i]?.count ?? 0; });
    setCounts(next);
  }, [tab, store, showSystem, onCount]);
  useEffect(() => { load(); const t = setInterval(load, 30_000); return () => clearInterval(t); }, [load]);

  // The order tickets appear on screen (grouped on the "Needs you" tab), used for "next ticket".
  const sections = useMemo(() => {
    if (tab !== "you") return [{ k: "all", label: "", items: tickets }];
    return GROUPS.map((g) => ({ ...g, items: tickets.filter((t) => groupOf(t) === g.k) })).filter((g) => g.items.length);
  }, [tickets, tab]);
  const ordered = useMemo(() => sections.flatMap((s) => s.items), [sections]);

  const cur = useMemo(() => tickets.find((t) => t.id === sel) ?? null, [tickets, sel]);
  useEffect(() => {
    if (!sel) { setMsgs([]); return; }
    supabase.from("ticket_messages").select("id,direction,from_addr,to_addr,sent_at,body_text,attachments").eq("ticket_id", sel).order("sent_at").then(({ data }) => setMsgs(data ?? []));
  }, [sel, cur?.last_message_at]);
  useEffect(() => { setDraft(cur?.draft_body ?? ""); setMsg(""); }, [cur?.id, cur?.draft_body]);
  const [instr, setInstr] = useState("");
  useEffect(() => { setInstr(""); setEditing(false); setShowAll(false); }, [cur?.id]);
  const actions = cur?.draft_actions ?? [];
  // Actions that run with a given reply: always-run ones + those tied to an option whose text is in that reply.
  const runFor = (body: string) => actions.filter((a) => !a.when || body.includes(a.when));
  const blanks = findBlanks(draft);
  const blanksLeft = blanks.length;
  const willRun = blanksLeft ? actions.filter((a) => !a.when) : runFor(draft);
  const doneIds = new Set((cur?.action_log ?? []).filter((l) => l.ok).map((l) => l.id));
  const raw0 = blanks[0] ?? "";
  const options = blanksLeft === 1 ? parseChoice(raw0) : null;
  const recommended = options ? Number(cur?.draft_reason?.match(/recommend[^.]*?option\s*(\d)/i)?.[1] ?? 0) - 1 : -1;
  const hasDraft = !!cur?.draft_body;
  // Drafts with a fill-in blank or several choices can't be one-click cards: open the full editor for those.
  const needsEditor = hasDraft && blanksLeft > 0 && !options;
  const showEditor = editing || needsEditor || (!hasDraft && cur?.status !== "for_claude");

  const nextAfter = (id: string) => {
    const i = ordered.findIndex((t) => t.id === id);
    return ordered[i + 1]?.id ?? ordered[i - 1]?.id ?? null;
  };
  const act = async (action: string, extra: Record<string, unknown> = {}) => {
    if (!cur) return;
    setBusy(action); setMsg(""); setFlash("");
    const who = `#${cur.ticket_no} ${cur.customer_name || cur.customer_email || ""}`.trim();
    const moveOn = ["send", "done", "instruct"].includes(action) && tab !== "done";
    const next = moveOn ? nextAfter(cur.id) : cur.id;
    try {
      const r: any = await callFn("inbox", { action, ticket_id: cur.id, ...extra });
      const text = action === "send" ? `${who}: ${(r.actions_done ?? []).length ? `${r.actions_done.join(" · ")}. ` : ""}Sent to ${r.to}.`
        : action === "done" ? `${who}: filed as Completed.`
        : action === "instruct" ? `${who}: sent to Claude. It stays open until Claude has done it.`
        : action === "cancel_instruction" ? "Taken back from Claude." : "Saved.";
      if (action === "instruct") setInstr("");
      await load();
      if (moveOn) { setSel(next); setFlash(text); } else setMsg(text);
    } catch (e) { setMsg((e as Error).message); }
    setBusy("");
  };
  const send = (body: string) => act("send", { body, actions: runFor(body).map((a) => a.id) });
  const syncNow = async () => {
    setBusy("sync"); setFlash("");
    try { await callFn("gmail-sync", {}); } catch (e) { setFlash((e as Error).message); }
    await load(); setBusy("");
  };

  const ticketNos = useMemo(() => new Set(tickets.map((t) => String(t.ticket_no))), [tickets]);
  const orders = cur ? orderNames(cur, ticketNos) : [];
  const adminHandle = cur ? (domains[cur.store_key] ?? "").replace(/\.myshopify\.com$/, "") : "";
  const inbound = msgs.filter((m) => m.direction === "in");
  const latestIn = inbound[inbound.length - 1] ?? msgs[msgs.length - 1] ?? null;
  const photoMsg = [...inbound].reverse().find((m) => (m.attachments ?? []).some((a) => isImg(a) && !(a.inline && a.size < 15_000))) ?? null;
  const shown = showAll ? msgs : latestIn ? [latestIn] : [];
  const youCount = counts.you ?? 0;

  return (
    <>
      <div className="between">
        <div>
          <div className="eyebrow">// SUPPORT INBOX · ALL STORES</div>
          <h1>{tab === "you" ? (youCount ? `${youCount} decision${youCount === 1 ? "" : "s"} waiting on you` : "Nothing is waiting on you") : "Support inbox"}</h1>
        </div>
        <div className="row" style={{ gap: 10, alignItems: "center" }}>
          <div className="syncbar" aria-label="Mailbox connections">
            {["cmp", "mvp", "arca"].map((k) => {
              const s = sync.find((x) => x.store_key === k);
              const col = !s?.last_sync_at ? "#7fa9bf" : s.ok ? "#3ee08f" : "#ff5d47";
              return (
                <span key={k} title={`${s?.mailbox ?? STORE_NAME[k]}: ${!s?.last_sync_at ? "waiting for Google access" : s.ok ? `synced ${ago(s.last_sync_at)} ago` : s.detail}`}>
                  <span className="dot" style={{ background: col }} /> {k.toUpperCase()} {!s?.last_sync_at ? "—" : s.ok ? ago(s.last_sync_at) : "ERROR"}
                </span>
              );
            })}
          </div>
          <form onSubmit={goTo}><input className="jump" value={jump} onChange={(e) => setJump(e.target.value)} placeholder="Go to #" aria-label="Go to ticket number" style={{ width: 90 }} /></form>
          <button className="btn" onClick={syncNow} disabled={busy === "sync"}>{busy === "sync" ? "SYNCING…" : "SYNC NOW"}</button>
        </div>
      </div>
      {sync.some((s) => s.ok === false) && <div className="panel hot">{sync.filter((s) => s.ok === false).map((s) => <div key={s.store_key}><b>{STORE_NAME[s.store_key]}</b>: {s.detail}</div>)}</div>}

      <div className="row" role="toolbar" aria-label="Filters" style={{ flexWrap: "wrap", gap: 8 }}>
        {TABS.map((f) => (
          <button key={f.k} className={`btn chip tab ${tab === f.k ? (f.k === "you" ? "on gold" : "on") : ""}`} onClick={() => { setTab(f.k); setSel(null); setFlash(""); }}>
            {f.label}{counts[f.k] !== undefined ? ` · ${counts[f.k]}` : ""}
          </button>
        ))}
        <button className={`btn chip ${showSystem ? "on" : ""}`} onClick={() => setShowSystem(!showSystem)} aria-pressed={showSystem}>SYSTEM MAIL {systemCount ? `(${systemCount})` : ""}</button>
        <span className="spacer" />
        {["all", "cmp", "mvp", "arca"].map((k) => <button key={k} className={`btn chip ${store === k ? "on" : ""}`} onClick={() => { setStore(k); setSel(null); }}>{k === "all" ? "ALL STORES" : k.toUpperCase()}</button>)}
      </div>
      {flash && <div className="panel flash" role="status">{flash}</div>}

      <div className="inbox">
        <section className="panel inbox-list" aria-label="Tickets">
          {tickets.length === 0 && <div className="sub" style={{ padding: 8 }}>{tab === "you" ? "All clear. Nothing needs a decision." : "Nothing here."}</div>}
          {sections.map((sec) => (
            <div key={sec.k} className="q-group">
              {sec.label && <div className="q-head"><span>{sec.label} · {sec.items.length}</span><span className="sub">longest wait first</span></div>}
              {sec.items.map((t) => {
                const st = STATUS[t.status];
                const amt = amountOf(t);
                const late = tab === "you" && daysSince(t.last_message_at) >= 7;
                return (
                  <button key={t.id} className={`ticket ${sel === t.id ? "on" : ""}`} onClick={() => setSel(t.id)}>
                    <div className="between" style={{ gap: 8, alignItems: "baseline" }}>
                      <span className={`t-from ${t.unread ? "unread" : ""}`}>{t.customer_name || t.customer_email} <span className="t-store">{t.store_key.toUpperCase()}</span></span>
                      <span className={`t-wait ${late ? "late" : ""}`}>{tab === "you" ? waitText(t.last_message_at) : ago(t.last_message_at)}</span>
                    </div>
                    <div className="t-ask">{t.status === "for_claude" && t.instruction ? `→ Claude: ${t.instruction}` : tab === "you" ? headline(t) : t.subject}</div>
                    <div className="between sub" style={{ gap: 8 }}>
                      <span>
                        {tab !== "you" && <span className="tag" style={{ color: st.col, borderColor: st.col, marginRight: 6 }}>{st.label}</span>}
                        {tab === "you" && t.status === "needs_you" && !t.draft_body && <span className="tag" style={{ color: st.col, borderColor: st.col, marginRight: 6 }}>NO DRAFT</span>}
                        {amt ?? ""}{amt && (t.draft_actions ?? []).length ? " · " : ""}{(t.draft_actions ?? []).length > 0 ? `${t.draft_actions.length} Shopify action${t.draft_actions.length > 1 ? "s" : ""}` : ""}
                        {t.in_spam ? " · SPAM" : ""}{t.category === "sms" ? " · TEXT" : ""}{t.category === "notification" ? " · SYSTEM" : ""}
                      </span>
                      <b className="tno">#{t.ticket_no}</b>
                    </div>
                  </button>
                );
              })}
            </div>
          ))}
        </section>

        <section className="panel inbox-thread" aria-label="Ticket">
          {!cur && <div className="sub">{ordered.length ? "Pick a ticket on the left. The decision shows first, the emails below it." : "Nothing to show."}</div>}
          {cur && (
            <>
              <div className="between" style={{ alignItems: "flex-start", gap: 12 }}>
                <div style={{ minWidth: 0 }}>
                  <div className="eyebrow"><span className="tno">TICKET #{cur.ticket_no}</span> · {(STORE_NAME[cur.store_key] ?? cur.store_key).toUpperCase()}{tab === "you" ? ` · ${GROUPS.find((g) => g.k === groupOf(cur))?.label}` : ` · ${STATUS[cur.status]?.label}`}</div>
                  <h2 className="t-title">{cur.customer_name || cur.customer_email}</h2>
                  <div className="sub" style={{ fontSize: 13 }}>{cur.subject} · {cur.customer_email}</div>
                  {orders.length > 0 && (
                    <div className="order-links">
                      {orders.map((n) => adminHandle
                        ? <a key={n} className="btn chip" href={`https://admin.shopify.com/store/${adminHandle}/orders?query=${encodeURIComponent(n)}`} target="_blank" rel="noopener noreferrer">ORDER {/^\d/.test(n) ? "#" : ""}{n} ↗</a>
                        : <span key={n} className="sub">Order {n}</span>)}
                    </div>
                  )}
                </div>
                {cur.status !== "done" && (
                  <div style={{ textAlign: "right" }}>
                    <div className={`wait-big ${daysSince(cur.last_message_at) >= 7 ? "late" : ""}`}>{waitText(cur.last_message_at)}</div>
                    <div className="sub">since last message{inbound.length > 1 ? ` · wrote ${inbound.length} times` : ""}</div>
                  </div>
                )}
              </div>

              {(cur.draft_reason || cur.note || photoMsg) && (
                <div className="happened">
                  <div style={{ flex: "1 1 320px", minWidth: 0 }}>
                    <div className="label">WHAT HAPPENED</div>
                    {cur.draft_reason && <div style={{ marginTop: 4 }}>{cur.draft_reason}</div>}
                    {cur.note && cur.note !== cur.draft_reason && <div style={{ marginTop: 6 }}>{cur.draft_reason ? <span className="label">NOTE </span> : null}{cur.note}</div>}
                  </div>
                  {photoMsg && <div style={{ flex: "0 1 auto" }}><div className="label">CUSTOMER'S PHOTOS</div><Attachments msg={photoMsg} /></div>}
                </div>
              )}

              {cur.status === "for_claude" && (
                <div className="panel" style={{ borderColor: "#b892ff" }}>
                  <div className="label" style={{ color: "#b892ff" }}>WAITING ON CLAUDE</div>
                  <div className="msg-body" style={{ marginTop: 4 }}>{cur.instruction}</div>
                  <div className="sub" style={{ marginTop: 6 }}>
                    {cur.instruction_by ?? "You"}{cur.instruction_at ? ` · ${when(cur.instruction_at)}` : ""}.
                    {" "}Claude does it on the next inbox run (or say "do my Hub tasks" in chat), then files the ticket. If it can't, it comes back to you with a note.
                  </div>
                  <button className="btn" style={{ marginTop: 8 }} disabled={!!busy} onClick={() => act("cancel_instruction")}>TAKE IT BACK</button>
                </div>
              )}

              {cur.status !== "done" && cur.status !== "for_claude" && (
                <div>
                  <div className="label" style={{ color: "#ffc24a", marginBottom: 8 }}>YOUR CALL</div>
                  <div className="opts">
                    {options && !editing && options.map((o, i) => {
                      const body = fillChoice(draft, raw0, o);
                      const acts = runFor(body);
                      return (
                        <div key={i} className={`opt ${i === recommended ? "rec" : ""}`}>
                          <div className="between" style={{ alignItems: "baseline" }}>
                            <span className="opt-title">OPTION {i + 1}</span>
                            {i === recommended && <span className="label" style={{ color: "#ffc24a" }}>RECOMMENDED</span>}
                          </div>
                          <div className="opt-say">{o ? <>“{o}”</> : <span className="sub">Leave that line out of the reply.</span>}</div>
                          <ul className="opt-does">
                            {acts.map((a) => <li key={a.id} className="does-act">{a.summary}{doneIds.has(a.id) ? " (already done)" : ""}</li>)}
                            {acts.length === 0 && <li>Email only. Nothing changes in Shopify.</li>}
                          </ul>
                          <span className="spacer" />
                          <button className={`btn ${i === recommended || recommended < 0 ? "gold" : "primary"}`} disabled={!!busy} onClick={() => send(body)}>
                            {busy === "send" ? "WORKING…" : acts.length ? `APPROVE, DO ${acts.length} ACTION${acts.length > 1 ? "S" : ""} & SEND` : "APPROVE & SEND"}
                          </button>
                        </div>
                      );
                    })}
                    {hasDraft && blanksLeft === 0 && !editing && (
                      <div className="opt rec">
                        <span className="opt-title">SEND CLAUDE'S REPLY</span>
                        <ul className="opt-does">
                          {willRun.map((a) => <li key={a.id} className="does-act">{a.summary}{doneIds.has(a.id) ? " (already done)" : ""}</li>)}
                          {willRun.length === 0 && <li>Email only. Nothing changes in Shopify.</li>}
                          <li>Sends the reply below to {cur.customer_email}</li>
                        </ul>
                        <span className="spacer" />
                        <button className="btn gold" disabled={!!busy} onClick={() => send(draft)}>
                          {busy === "send" ? "WORKING…" : willRun.length ? `APPROVE, DO ${willRun.length} ACTION${willRun.length > 1 ? "S" : ""} & SEND` : "APPROVE & SEND"}
                        </button>
                      </div>
                    )}
                    {needsEditor && !editing && (
                      <div className="opt">
                        <span className="opt-title">NEEDS A DETAIL FROM YOU</span>
                        <div className="sub">This reply has {blanksLeft} blank{blanksLeft > 1 ? "s" : ""} only you can fill in. They're listed just below.</div>
                      </div>
                    )}
                    <div className="opt claude">
                      <label className="field" style={{ flex: 1 }}><span className="opt-title">{hasDraft ? "SOMETHING ELSE" : "TELL CLAUDE WHAT TO DO"}</span>
                        <textarea rows={3} value={instr} onChange={(e) => setInstr(e.target.value)}
                          placeholder='e.g. "Send a free reprint, same design, and let him know" or "Refund $10.50, no reply needed"' />
                      </label>
                      <button className="btn" style={{ borderColor: "#b892ff", color: "#d9c6ff" }} disabled={!!busy || instr.trim().length < 3} onClick={() => act("instruct", { instruction: instr })}>
                        {busy === "instruct" ? "SENDING…" : "SEND TO CLAUDE"}
                      </button>
                    </div>
                  </div>
                  <div className="sub" style={{ marginTop: 8 }}>Shopify actions run first. If one fails, the customer gets no email. After you choose, the next ticket opens.</div>
                </div>
              )}

              {cur.status !== "done" && cur.status !== "for_claude" && !showEditor && hasDraft && (
                <div className="reply-preview">
                  <div className="between" style={{ alignItems: "baseline" }}>
                    <div className="label">REPLY {(cur.customer_name || "THE CUSTOMER").split(" ")[0].toUpperCase()} WILL GET</div>
                    <button className="link" onClick={() => setEditing(true)}>Edit reply</button>
                  </div>
                  <div className="msg-body">
                    {options ? <>{draft.split(raw0)[0]}<mark className="pick">the option you pick</mark>{draft.split(raw0).slice(1).join(raw0)}</> : draft}
                  </div>
                </div>
              )}

              {cur.status !== "done" && cur.status !== "for_claude" && showEditor && (
                <div className="reply">
                  <Blanks draft={draft} setDraft={setDraft} actions={actions} onPick={() => undefined} />
                  <label className="field"><span className="label">REPLY {hasDraft ? "(DRAFT BY CLAUDE — EDIT FREELY)" : ""}</span>
                    <textarea rows={8} value={draft} onChange={(e) => setDraft(e.target.value)} placeholder="Write a reply…"
                      style={blanksLeft ? { borderColor: "#ff5d47", boxShadow: "0 0 0 1px #ff5d47" } : undefined} />
                  </label>
                  {blanksLeft > 0 && <Preview draft={draft} />}
                  <div className={`panel ${willRun.length ? "warm" : ""}`} style={{ marginTop: 10 }}>
                    <div className="label">WHAT APPROVING DOES</div>
                    {blanksLeft > 0 && actions.some((a) => a.when) && <div className="sub" style={{ marginTop: 4 }}>Depends on the option you pick. Each option above shows what it does.</div>}
                    <ol style={{ margin: "6px 0 0", paddingLeft: 20 }}>
                      {willRun.map((a) => <li key={a.id}>{a.summary}{doneIds.has(a.id) ? " (already done)" : ""}</li>)}
                      <li>Send this reply to {cur.customer_email}</li>
                    </ol>
                    {willRun.length === 0 && blanksLeft === 0 && <div className="sub" style={{ marginTop: 6 }}>Email only. Nothing changes in Shopify and nobody else is notified.</div>}
                    {willRun.length > 0 && <div className="sub" style={{ marginTop: 6 }}>Actions run first. If any fails, the email is not sent.</div>}
                  </div>
                  <div className="row" style={{ marginTop: 10, flexWrap: "wrap", gap: 10 }}>
                    <button className="btn gold" disabled={!!busy || draft.trim().length < 2 || blanksLeft > 0} onClick={() => send(draft)}>
                      {busy === "send" ? "WORKING…" : blanksLeft ? `FILL ${blanksLeft} BLANK${blanksLeft > 1 ? "S" : ""} FIRST` : willRun.length ? `APPROVE, DO ${willRun.length} ACTION${willRun.length > 1 ? "S" : ""} & SEND` : "APPROVE & SEND"}
                    </button>
                    <button className="btn" disabled={!!busy} onClick={() => act("save_draft", { body: draft })}>SAVE DRAFT</button>
                    {hasDraft && <button className="btn" disabled={!!busy} onClick={() => act("discard_draft")}>DISCARD DRAFT</button>}
                    {editing && !needsEditor && hasDraft && <button className="btn" disabled={!!busy} onClick={() => { setDraft(cur.draft_body ?? ""); setEditing(false); }}>BACK TO OPTIONS</button>}
                  </div>
                </div>
              )}

              <div>
                <div className="between" style={{ alignItems: "baseline", marginBottom: 8 }}>
                  <div className="label">CONVERSATION{!showAll && msgs.length > 1 ? " · LATEST FROM CUSTOMER" : ""}</div>
                  {msgs.length > 1 && <button className="link" onClick={() => setShowAll(!showAll)}>{showAll ? "Show latest only" : `Show all ${msgs.length} messages`}</button>}
                </div>
                <div className="msgs">
                  {shown.map((m) => (
                    <div key={m.id} className={`msg ${m.direction}`}>
                      <div className="sub mono">{m.direction === "in" ? m.from_addr : "You"} · {when(m.sent_at)}</div>
                      <div className={`msg-body ${showAll ? "" : "clamp"}`}>{tidy(m.body_text)}</div>
                      {m.id !== photoMsg?.id && <Attachments msg={m} />}
                    </div>
                  ))}
                  {msgs.length === 0 && <div className="sub">Loading the emails…</div>}
                </div>
              </div>

              <div className="row foot-actions">
                {cur.status !== "done" && ordered.length > 1 && <button className="btn" disabled={!!busy} onClick={() => setSel(nextAfter(cur.id))}>SKIP FOR NOW</button>}
                {cur.status !== "done" && <button className="btn" disabled={!!busy} onClick={() => act("done")}>FILE AS DONE, NO REPLY</button>}
                {cur.status === "done" && <button className="btn" onClick={() => act("reopen")}>REOPEN</button>}
                <span className="spacer" />
                {ordered.length > 0 && <span className="sub">Ticket {ordered.findIndex((t) => t.id === cur.id) + 1} of {ordered.length}</span>}
              </div>
              {msg && <div className="sub" role="status">{msg}</div>}
            </>
          )}
        </section>
      </div>
    </>
  );
}

// ---------- Blanks Claude leaves in drafts ----------
// [[CHOOSE: option A || option B]] -> one-tap buttons; [[ADD: ship date]] -> a field. Old style [ADD ...] / [CHOOSE ONE: a / b] too.
const BLANK_RE = /\[\[[^\]]+\]\]|\[(?:ADD|CHOOSE|INSERT|FILL|TBD|PICK)\b[^\]]*\]/gi;
export const findBlanks = (s: string) => s.match(BLANK_RE) ?? [];
function parseBlank(raw: string): { kind: "choose" | "add"; label: string; options: string[] } {
  const inner = raw.replace(/^\[\[?|\]\]?$/g, "").trim();
  const m = inner.match(/^(CHOOSE(?: ONE)?|PICK(?: ONE)?)\s*:?\s*([\s\S]*)$/i);
  if (m) {
    const parts = m[2].split(/\s*\|\|\s*|\s+\/\s+(?=[A-Z])/).map((x) => x.trim()).filter(Boolean);
    if (parts.length > 1) return { kind: "choose", label: "Pick one", options: parts };
  }
  return { kind: "add", label: inner.replace(/^(ADD|INSERT|FILL|TBD)\s*:?\s*/i, "") || "Fill this in", options: [] };
}

export type HubAction = { id: string; when?: string | null; type: string; summary: string; order?: string };

function Blanks({ draft, setDraft, actions, onPick }: { draft: string; setDraft: (s: string) => void; actions: HubAction[]; onPick: (text: string) => void }) {
  const blanks = findBlanks(draft);
  const [vals, setVals] = useState<Record<string, string>>({});
  if (!blanks.length) return null;
  const fill = (raw: string, text: string) => { if (text.trim()) setDraft(draft.replace(raw, text.trim())); };
  return (
    <div className="panel hot" style={{ marginBottom: 10 }} role="alert">
      <div className="label" style={{ color: "#ff5d47" }}>FILL {blanks.length} BLANK{blanks.length > 1 ? "S" : ""} BEFORE SENDING</div>
      {blanks.map((raw, i) => {
        const b = parseBlank(raw);
        return (
          <div key={raw + i} style={{ marginTop: 10 }}>
            <div className="sub" style={{ color: "#ff8b78" }}>{b.kind === "choose" ? "Pick one:" : `Add: ${b.label}`}</div>
            {b.kind === "choose" ? (
              <div style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: 6 }}>
                {b.options.map((o) => {
                  const acts = actions.filter((a) => a.when === o);
                  return (
                    <button key={o} className="btn" style={{ textAlign: "left", whiteSpace: "normal" }} onClick={() => { onPick(o); fill(raw, o); }}>
                      {o}
                      {acts.map((a) => <span key={a.id} style={{ display: "block", marginTop: 4, color: "#ffc24a", fontSize: 12 }}>⚡ Also: {a.summary}</span>)}
                      {!acts.length && <span style={{ display: "block", marginTop: 4, color: "#7fa9bf", fontSize: 12 }}>✉ Email only. Nothing changes in Shopify.</span>}
                    </button>
                  );
                })}
              </div>
            ) : (
              <form className="row" style={{ marginTop: 6 }} onSubmit={(e) => { e.preventDefault(); fill(raw, vals[raw] ?? ""); }}>
                <input style={{ flex: 1, padding: "9px 10px", borderRadius: 6, border: "1px solid #ff5d47", background: "rgba(255,93,71,0.06)", color: "inherit", font: "inherit" }}
                  placeholder={b.label} value={vals[raw] ?? ""} onChange={(e) => setVals({ ...vals, [raw]: e.target.value })} aria-label={b.label} />
                <button className="btn gold" disabled={!(vals[raw] ?? "").trim()}>USE</button>
              </form>
            )}
          </div>
        );
      })}
    </div>
  );
}

function Preview({ draft }: { draft: string }) {
  const parts: (string | { blank: string })[] = [];
  let last = 0;
  for (const m of draft.matchAll(BLANK_RE)) {
    parts.push(draft.slice(last, m.index));
    parts.push({ blank: m[0] });
    last = (m.index ?? 0) + m[0].length;
  }
  parts.push(draft.slice(last));
  return (
    <div style={{ marginTop: 8 }}>
      <div className="label">PREVIEW</div>
      <div className="msg-body" style={{ padding: 12, border: "1px solid var(--line)", borderRadius: 8 }}>
        {parts.map((p, i) => typeof p === "string" ? <span key={i}>{p}</span>
          : <mark key={i} style={{ background: "rgba(255,93,71,0.2)", color: "#ff5d47", fontWeight: 700, borderRadius: 3, padding: "0 2px" }}>{p.blank}</mark>)}
      </div>
    </div>
  );
}

// ---------- Files customers attach ----------
// Images show as thumbnails (click for full size); other files are download links. Bytes come from Gmail on demand.
const isImg = (a: Attachment) => /^image\/(png|jpe?g|gif|webp)$/.test(a.mime);
const kb = (n: number) => (n > 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`);

function Attachments({ msg }: { msg: Msg }) {
  // Skip tiny inline images (email signature logos, tracking pixels).
  const files = (msg.attachments ?? []).filter((a) => !(a.inline && isImg(a) && a.size < 15_000));
  if (!files.length) return null;
  return (
    <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginTop: 8 }} aria-label="Attachments">
      {files.map((a) => <AttachmentItem key={a.part_id} msgId={msg.id} a={a} />)}
    </div>
  );
}

function AttachmentItem({ msgId, a }: { msgId: string; a: Attachment }) {
  const [url, setUrl] = useState<string | null>(null);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    const blob = await fetchFile("attachment", { message_id: msgId, part_id: a.part_id });
    return URL.createObjectURL(blob);
  }, [msgId, a.part_id]);
  useEffect(() => {
    if (!isImg(a)) return;
    let made: string | null = null, live = true;
    load().then((u) => { made = u; if (live) setUrl(u); else URL.revokeObjectURL(u); }).catch((e) => live && setErr((e as Error).message));
    return () => { live = false; if (made) URL.revokeObjectURL(made); };
  }, [a, load]);
  const open = async () => {
    if (url) { window.open(url, "_blank", "noopener"); return; }
    setBusy(true); setErr("");
    try {
      const u = await load();
      const link = document.createElement("a");
      link.href = u; link.download = a.filename; link.click();
      setTimeout(() => URL.revokeObjectURL(u), 60_000);
    } catch (e) { setErr((e as Error).message); }
    setBusy(false);
  };
  const box: React.CSSProperties = { border: "1px solid var(--line)", borderRadius: 6, padding: 4, background: "transparent", color: "inherit", font: "inherit", cursor: "pointer", textAlign: "left" };
  if (isImg(a)) {
    return (
      <button style={box} onClick={open} title={`${a.filename} · ${kb(a.size)} · click for full size`}>
        {url ? <img src={url} alt={a.filename} style={{ display: "block", width: 140, height: 105, objectFit: "cover", borderRadius: 4 }} />
          : <div className="sub" style={{ width: 140, height: 105, display: "grid", placeItems: "center", textAlign: "center" }}>{err ? `Couldn't load: ${err}` : "Loading photo…"}</div>}
        <div className="sub mono" style={{ maxWidth: 140, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", marginTop: 4 }}>{a.filename}</div>
      </button>
    );
  }
  return (
    <button style={{ ...box, padding: "8px 10px" }} onClick={open} disabled={busy} title="Download">
      📎 {a.filename} <span className="sub">· {kb(a.size)}{busy ? " · downloading…" : ""}{err ? ` · ${err}` : ""}</span>
    </button>
  );
}
