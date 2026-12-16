import { useEffect, useState } from "react";
import { api } from "../../lib/api.js";
import { navigate } from "../../lib/navigation.js";
import { formatDateTime } from "../../lib/time.js";
import Modal from "../guide/Modal.jsx";
import IntegrationKeys from "./IntegrationKeys.jsx";

const emptyStaticForm = { slug: "", title: "", description: "", icon: "", backgroundImage: "", discordWebhookUrl: "", password: "", maxViewers: "", spoilerDelaySeconds: "" };
const views = { shares: "Shares", schedules: "Schedules", keys: "API keys" };

function shareTimeSummary(share) {
  if (share.kind === "static") {
    return share.next_event_at ? `Next event ${formatDateTime.format(new Date(share.next_event_at * 1000))}` : "No upcoming events";
  }
  return [share.channel_name, formatDateTime.format(new Date(share.starts_at * 1000))].filter(Boolean).join(" · ");
}

export default function AdminPage() {
  const [shares, setShares] = useState([]);
  const [view, setView] = useState("shares");
  const [query, setQuery] = useState("");
  const [keysOpened, setKeysOpened] = useState(false);
  const [message, setMessage] = useState("");
  const [loading, setLoading] = useState(true);
  const [form, setForm] = useState(emptyStaticForm);
  const [dialog, setDialog] = useState(null);
  const [dialogError, setDialogError] = useState("");
  const [busy, setBusy] = useState(false);

  async function loadShares() {
    setLoading(true);
    try {
      const response = await api("/api/shares");
      if (!response.ok) throw new Error("Could not load shares.");
      setShares((await response.json()).shares || []);
    } catch (error) {
      setMessage(error.message);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => { loadShares(); }, []);

  function openDialog(value) {
    setDialogError("");
    setDialog(value);
  }

  async function createStaticShare(event) {
    event.preventDefault();
    setBusy(true);
    setDialogError("");
    try {
      const response = await api("/api/static-shares", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(form),
      });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error || "Could not create schedule.");
      setForm(emptyStaticForm);
      setQuery("");
      setView("schedules");
      setDialog(null);
      setMessage("Schedule created. Choose Manage to add events.");
      await loadShares();
    } catch (error) {
      setDialogError(error.message);
    } finally {
      setBusy(false);
    }
  }

  async function deleteShare(share) {
    setBusy(true);
    setDialogError("");
    try {
      const endpoint = share.kind === "static" ? "/api/static-shares" : "/api/shares";
      const response = await api(`${endpoint}/${share.id}`, { method: "DELETE" });
      if (!response.ok) throw new Error("Could not delete the share.");
      setDialog(null);
      setMessage("Share deleted.");
      await loadShares();
    } catch (error) {
      setDialogError(error.message);
    } finally {
      setBusy(false);
    }
  }

  async function copyShare(share) {
    try {
      await navigator.clipboard.writeText(new URL(share.url, window.location.origin).href);
      setMessage(`Copied the link for ${share.title || share.slug}.`);
    } catch {
      setMessage("Could not copy the link. Open the share to copy its address.");
    }
  }

  const schedules = shares.filter(share => share.kind === "static");
  const temporaryShares = shares.filter(share => share.kind !== "static");
  const candidates = view === "schedules" ? schedules : temporaryShares;
  const needle = query.trim().toLowerCase();
  const visibleShares = candidates.filter(share => [share.title, share.slug, share.channel_name]
    .some(value => value?.toLowerCase().includes(needle)));
  const closeDialog = () => { if (!busy) setDialog(null); };
  const field = (key, label, props = {}) => (
    <label>{label}<input value={form[key]} onChange={event => setForm({ ...form, [key]: event.target.value })} {...props} /></label>
  );

  return (
    <main className="adminShell">
      <header className="adminHeader">
        <h1>Share Admin</h1>
        <div className="toolbar">
          <button type="button" onClick={() => navigate("/")}>Guide</button>
          <button type="button" onClick={async () => {
            const response = await fetch("/api/logout", { method: "POST" });
            if (response.ok) navigate("/login");
          }}>Log out</button>
        </div>
      </header>
      <div className="adminWorkspace">
        <nav className="adminWorkspaceNav" aria-label="Share administration">
          {Object.entries(views).map(([id, label]) => (
            <button type="button" key={id} aria-current={view === id ? "page" : undefined} onClick={() => { setView(id); if (id === "keys") setKeysOpened(true); setQuery(""); setMessage(""); }}>
              {label}{id !== "keys" && <small>{id === "shares" ? temporaryShares.length : schedules.length}</small>}
            </button>
          ))}
        </nav>
        {message && <p className="adminNotice" role="status">{message}</p>}
        <div hidden={view !== "keys"}>{keysOpened && <IntegrationKeys />}</div>
        {view !== "keys" && (
          <section className="adminDirectory" aria-label={views[view]} aria-busy={loading}>
            <div className="adminDirectoryHeader">
              <div>
                <h2>{views[view]}</h2>
                <p>{view === "schedules" ? "Recurring watch pages with scheduled events." : "Temporary links for channels and programmes."}</p>
              </div>
              {view === "schedules"
                ? <button type="button" className="primary" onClick={() => openDialog("create")}>New schedule</button>
                : <button type="button" className="primary" onClick={() => navigate("/")}>Create from guide</button>}
            </div>
            <div className="adminDirectoryTools">
              <input type="search" aria-label={`Search ${views[view].toLowerCase()}`} placeholder="Search by title, link or channel" value={query} onChange={event => setQuery(event.target.value)} />
              <button type="button" disabled={loading} onClick={loadShares}>Refresh</button>
            </div>
            {!visibleShares.length && <p className="emptyState">{loading ? "Loading…" : needle ? "No matching results." : view === "schedules" ? "No schedules yet." : "No temporary shares yet."}</p>}
            <div className="adminDirectoryList">
              {visibleShares.map(share => (
                <article key={share.id} className="adminShareRow">
                  <div className="adminShareMeta">
                    <strong>{share.title || share.slug}</strong>
                    <a href={share.url} target="_blank" rel="noreferrer">/s/{share.slug}</a>
                    <span>{shareTimeSummary(share)}</span>
                    <small>{share.kind === "static" && `${share.event_count} scheduled · `}{share.opened_count || 0} opens{share.has_password && " · Password protected"}{share.max_viewers ? ` · ${share.max_viewers} viewer limit` : ""}{share.spoiler_delay_seconds ? ` · ${share.spoiler_delay_seconds}s spoiler delay` : ""}{share.has_discord_webhook && " · Discord enabled"}</small>
                  </div>
                  <div className="adminShareActions">
                    <button type="button" onClick={() => copyShare(share)}>Copy link</button>
                    <button type="button" onClick={() => navigate(`/admin/s/${share.admin_ref || `${share.kind}-${share.id}`}`)}>Manage</button>
                    <button type="button" className="danger" onClick={() => openDialog(share)}>Delete</button>
                  </div>
                </article>
              ))}
            </div>
          </section>
        )}
      </div>
      {dialog === "create" && (
        <Modal title="New schedule" onClose={closeDialog}>
          <form className="createShareForm" onSubmit={createStaticShare}>
            {field("title", "Title", { autoFocus: true })}
            {field("slug", "Link name", { placeholder: "Optional" })}
            {field("description", "Description")}
            <details className="shareAdvanced"><summary>Artwork and advanced settings</summary>
              <div className="shareAdvancedFields">
                {field("icon", "Icon image URL")}
                {field("backgroundImage", "Background image URL")}
                {field("discordWebhookUrl", "Discord webhook URL", { type: "password", autoComplete: "off" })}
                {field("password", "Share password", { type: "password", autoComplete: "new-password" })}
                {field("maxViewers", "Viewer limit", { type: "number", min: 0, placeholder: "Unlimited" })}
                {field("spoilerDelaySeconds", "Spoiler delay in seconds", { type: "number", min: 0, max: 600 })}
              </div>
            </details>
            {dialogError && <p role="alert">{dialogError}</p>}
            <footer className="createShareActions">
              <button type="button" onClick={closeDialog} disabled={busy}>Cancel</button>
              <button type="submit" className="primary" disabled={busy}>{busy ? "Creating…" : "Create schedule"}</button>
            </footer>
          </form>
        </Modal>
      )}
      {dialog && dialog !== "create" && (
        <Modal title="Delete share" onClose={closeDialog}>
          <div className="createShareForm">
            <p>Delete <strong>{dialog.title || dialog.slug}</strong>? The watch link{dialog.kind === "static" && " and its schedule"} will be removed.</p>
            {dialogError && <p role="alert">{dialogError}</p>}
            <footer className="createShareActions">
              <button type="button" onClick={closeDialog} disabled={busy} autoFocus>Cancel</button>
              <button type="button" className="danger" disabled={busy} onClick={() => deleteShare(dialog)}>{busy ? "Deleting…" : "Delete share"}</button>
            </footer>
          </div>
        </Modal>
      )}
    </main>
  );
}
