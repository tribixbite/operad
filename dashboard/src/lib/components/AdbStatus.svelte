<script lang="ts">
  /**
   * AdbStatus.svelte — the ADB card: devices on the shared adb server, and a
   * tile per configured test device ([[adb.device]]) showing whether it is
   * online, listed but unusable (offline / unauthorized), or down. A device
   * online on a rotating wireless-debugging port gets a "5555" button that
   * pins it to the fixed port so reconnects keep working. Tapping a tile
   * opens a panel with the device's address, serials, Android version,
   * battery/charging and screen state, read live while it is open.
   */
  import { fetchAdbOverview, fetchAdbDevice, adbConnect, adbDisconnectDevice, adbReconnect, adbPinPort } from "$lib/api";
  import type { AdbDevice, AdbDeviceDetails, AdbExpectedDevice } from "$lib/types";
  import AdbDeviceIcon from "./AdbDeviceIcon.svelte";

  let devices: AdbDevice[] = $state([]);
  let expected: AdbExpectedDevice[] = $state([]);
  /** Port pin-port moves a device to (PINNED_ADB_PORT in the daemon). */
  const PINNED_PORT = 5555;
  /** Names of configured devices with a reconnect or pin in flight */
  let reconnecting: Set<string> = $state(new Set());
  /** Last reconnect result per device name, shown in the tile's tooltip/line */
  let reconnectMsg: Record<string, string> = $state({});
  let connecting = $state(false);
  /** Track which serials are currently being disconnected */
  let disconnectingSerials: Set<string> = $state(new Set());
  let error: string | null = $state(null);
  /** Name of the tile whose detail panel is open, null when none. */
  let openName: string | null = $state(null);
  let details: AdbDeviceDetails | null = $state(null);
  let detailsLoading = $state(false);
  let detailsError: string | null = $state(null);

  async function loadDetails(name: string) {
    detailsLoading = true;
    try {
      const r = await fetchAdbDevice(name);
      if (openName !== name) return; // closed or switched meanwhile
      details = r.details;
      detailsError = null;
    } catch {
      if (openName === name) detailsError = "Could not read the device";
    } finally {
      detailsLoading = false;
    }
  }

  function toggleOpen(name: string) {
    if (openName === name) {
      openName = null;
      return;
    }
    openName = name;
    details = null;
    detailsError = null;
    void loadDetails(name);
  }

  // While a panel is open, re-read its device every 10 s (battery, screen).
  $effect(() => {
    const name = openName;
    if (!name || typeof window === "undefined") return;
    const id = setInterval(() => void loadDetails(name), 10_000);
    return () => clearInterval(id);
  });

  const openDevice = $derived(expected.find((e) => e.name === openName) ?? null);

  /** "85% · charging (USB)" */
  function batteryText(b: NonNullable<AdbDeviceDetails["battery"]>): string {
    const lvl = b.level === null ? "?" : `${b.level}%`;
    const src = b.plugged.length ? ` (${b.plugged.join("+")})` : "";
    return `${lvl} · ${b.status}${src}`;
  }

  async function refresh() {
    try {
      const overview = await fetchAdbOverview();
      devices = overview.devices;
      expected = overview.expected ?? [];
      error = null;
    } catch {
      error = "Failed to check ADB";
    }
  }

  async function handleConnect() {
    connecting = true;
    error = null;
    const scanTimeout = setTimeout(() => {
      connecting = false;
      error = "Connection scan timed out";
    }, 30_000);
    try {
      const result = await adbConnect();
      clearTimeout(scanTimeout);
      if (!result.ok) error = result.message ?? "Connection failed";
      setTimeout(refresh, 2000);
    } catch {
      clearTimeout(scanTimeout);
      error = "Connect request failed";
    } finally {
      connecting = false;
    }
  }

  async function handleDisconnectDevice(serial: string) {
    disconnectingSerials = new Set([...disconnectingSerials, serial]);
    try {
      const result = await adbDisconnectDevice(serial);
      if (!result.ok) error = result.message ?? "Disconnect failed";
      setTimeout(refresh, 1000);
    } catch {
      error = "Disconnect failed";
    } finally {
      const next = new Set(disconnectingSerials);
      next.delete(serial);
      disconnectingSerials = next;
    }
  }

  async function handleReconnect(dev: AdbExpectedDevice) {
    reconnecting = new Set([...reconnecting, dev.name]);
    try {
      const r = await adbReconnect(dev.name);
      reconnectMsg = { ...reconnectMsg, [dev.name]: r.message ?? (r.ok ? "connected" : "failed") };
      await refresh();
    } finally {
      const next = new Set(reconnecting);
      next.delete(dev.name);
      reconnecting = next;
    }
  }

  async function handlePin(dev: AdbExpectedDevice) {
    reconnecting = new Set([...reconnecting, dev.name]);
    try {
      const r = await adbPinPort(dev.name);
      reconnectMsg = { ...reconnectMsg, [dev.name]: r.message ?? (r.ok ? `on ${PINNED_PORT}` : "pin failed") };
      if (!r.ok) error = `${dev.name}: ${r.message ?? "pin failed"}`;
      await refresh();
    } finally {
      const next = new Set(reconnecting);
      next.delete(dev.name);
      reconnecting = next;
    }
  }

  /** Online, but on a port other than 5555 (mirrors canPinPort in the daemon). */
  function canPin(d: AdbExpectedDevice): boolean {
    return d.status === "online" && d.listedPort !== null && d.listedPort !== PINNED_PORT;
  }

  /** Tile colour class + short status word for a configured device. */
  function tileState(d: AdbExpectedDevice): { tone: "up" | "warn" | "down"; text: string; detail: string } {
    switch (d.status) {
      case "online":
        return { tone: "up", text: "online", detail: `${d.serial} on adb server ${d.servers.join(", ")}` };
      case "unauthorized":
        return { tone: "warn", text: "unauthorized", detail: `${d.serial}: accept the RSA key prompt on the device` };
      case "offline":
        return { tone: "warn", text: d.state === "offline" ? "offline" : (d.state ?? "offline"), detail: `${d.serial} is listed but has no transport; reconnect it` };
      case "missing":
        if (d.reachable === true) return { tone: "down", text: "adb detached", detail: `${d.host}:${d.port} answers, but no adb server lists it` };
        if (d.reachable === false) return { tone: "down", text: "unreachable", detail: `${d.host}:${d.port} does not answer: off Wi-Fi, asleep or powered off` };
        return { tone: "down", text: "not connected", detail: `${d.host}: not listed by any adb server` };
    }
  }

  // Initial fetch + poll every 15s — cleaned up on component destroy
  $effect(() => {
    if (typeof window === "undefined") return;
    refresh();
    const id = setInterval(refresh, 15_000);
    return () => clearInterval(id);
  });

  /** Extract short label from serial (e.g. "192.168.1.100:42555" → ":42555") */
  function shortSerial(serial: string): string {
    if (serial.length <= 20) return serial;
    const parts = serial.split(":");
    return parts[0].slice(0, 7) + "..." + parts[0].slice(-3) + (parts[1] ? ":" + parts[1] : "");
  }

  /** Serials already shown as a configured tile — not repeated as chips. */
  const tiledSerials = $derived(new Set(expected.map((e) => e.serial).filter((s): s is string => !!s)));
  const onlineDevices = $derived(devices.filter((d) => d.state === "device" && !tiledSerials.has(d.serial)));
  const offlineDevices = $derived(devices.filter((d) => d.state !== "device" && !tiledSerials.has(d.serial)));
  const connected = $derived(devices.some((d) => d.state === "device"));
  const upCount = $derived(expected.filter((e) => e.status === "online").length);
</script>

<div class="card compact-card">
  <div class="card-header">
    <span class="header-left">
      <span class="dot" class:dot-green={connected} class:dot-dim={!connected}></span>
      <span class="label">ADB</span>
      {#if expected.length > 0}
        <span
          class="summary"
          class:summary-ok={upCount === expected.length}
          class:summary-bad={upCount < expected.length}
          title="{upCount} of {expected.length} test devices online"
        >{upCount}/{expected.length}</span>
      {/if}
    </span>

    {#if connected}
      <span class="device-list">
        {#each onlineDevices as dev}
          <span class="device-chip" title={dev.serial}>
            <span class="serial">{shortSerial(dev.serial)}</span>
            <button
              class="btn-chip danger"
              onclick={() => handleDisconnectDevice(dev.serial)}
              disabled={disconnectingSerials.has(dev.serial)}
              title="Disconnect {dev.serial}"
            >
              {disconnectingSerials.has(dev.serial) ? "…" : "×"}
            </button>
          </span>
        {/each}
      </span>
      <!-- Connect button to add more devices -->
      <button class="btn-icon primary" onclick={handleConnect} disabled={connecting} title="Connect another device">
        {connecting ? "…" : "+"}
      </button>
    {:else}
      <span class="offline-text">{connecting ? "scanning…" : "offline"}</span>
      <button class="btn-icon primary" onclick={handleConnect} disabled={connecting} title="Connect ADB (wireless scan)">
        {connecting ? "…" : "↻"}
      </button>
    {/if}
  </div>

  {#if expected.length > 0}
    <div class="tiles">
      {#each expected as d (d.name)}
        {@const t = tileState(d)}
        <div
          class="tile tone-{t.tone}"
          class:tile-open={openName === d.name}
          role="button"
          tabindex="0"
          aria-expanded={openName === d.name}
          onclick={() => toggleOpen(d.name)}
          onkeydown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); toggleOpen(d.name); } }}
          title="{d.name}{d.model ? ` (${d.model})` : ''}: {t.detail}{reconnectMsg[d.name] ? ` — ${reconnectMsg[d.name]}` : ''}"
        >
          <span class="tile-icon">
            <AdbDeviceIcon kind={d.icon} />
            <span class="status-pip" aria-hidden="true"></span>
          </span>
          <span class="tile-name">{d.name}</span>
          <span class="tile-status">{t.text}</span>
          {#if t.tone !== "up"}
            <button
              class="tile-btn"
              onclick={(e) => { e.stopPropagation(); handleReconnect(d); }}
              disabled={reconnecting.has(d.name)}
              aria-label="Reconnect {d.name}"
              title="adb connect {d.host}:{d.port ?? PINNED_PORT}"
            >{reconnecting.has(d.name) ? "…" : "↻"}</button>
          {:else if canPin(d)}
            <button
              class="tile-btn pin-btn"
              onclick={(e) => { e.stopPropagation(); handlePin(d); }}
              disabled={reconnecting.has(d.name)}
              aria-label="Move {d.name} to port {PINNED_PORT}"
              title="On rotating port {d.listedPort}: adb tcpip {PINNED_PORT}, then connect {d.host}:{PINNED_PORT} (lasts until the device reboots; adb drops for a few seconds)"
            >{reconnecting.has(d.name) ? "pinning…" : `→ ${PINNED_PORT}`}</button>
          {/if}
        </div>
      {/each}
    </div>
    {#if openDevice}
      {@const d = openDevice}
      <div class="detail" aria-live="polite">
        <div class="detail-head">
          <span class="detail-name">{d.name}</span>
          <span class="detail-state tone-text-{tileState(d).tone}">{tileState(d).text}</span>
          {#if detailsLoading}<span class="detail-dim">reading…</span>{/if}
          <button class="detail-close" onclick={() => (openName = null)} aria-label="Close details">×</button>
        </div>
        <dl class="detail-grid">
          <dt>IP</dt>
          <dd>
            {d.host}{d.listedPort ? `:${d.listedPort}` : d.port ? `:${d.port}` : ""}
            {#if d.host !== d.configuredHost}<span class="detail-dim"> (config: {d.configuredHost})</span>{/if}
          </dd>
          {#if details?.screen}
            <dt>Screen</dt>
            <dd class="screen-{details.screen}">{details.screen}{details.wakefulness ? ` · ${details.wakefulness.toLowerCase()}` : ""}</dd>
          {/if}
          {#if details?.battery}
            <dt>Battery</dt>
            <dd class:charging={details.battery.status === "charging" || details.battery.plugged.length > 0}>
              {details.battery.plugged.length ? "⚡ " : ""}{batteryText(details.battery)}{details.battery.temperatureC !== null ? ` · ${details.battery.temperatureC.toFixed(1)}°C` : ""}
            </dd>
          {/if}
          <dt>adb</dt>
          <dd>{d.serial ?? "not listed"}{d.servers.length ? ` · server ${d.servers.join(", ")}` : ""} <span class="detail-dim">(uses {d.server})</span></dd>
          <dt>Serial</dt>
          <dd>{details?.hwSerial ?? d.hwSerial ?? "—"}</dd>
          <dt>Model</dt>
          <dd>{details ? [details.manufacturer, details.model].filter(Boolean).join(" ") || "—" : (d.model ?? "—")}</dd>
          {#if details?.android}
            <dt>Android</dt>
            <dd>{details.android}{details.sdk ? ` (SDK ${details.sdk})` : ""}</dd>
          {/if}
          {#if details?.screenSize}
            <dt>Display</dt>
            <dd>{details.screenSize}</dd>
          {/if}
        </dl>
        {#if !details && !detailsLoading && d.status !== "online"}
          <div class="detail-dim">Live details need the device online.</div>
        {/if}
        {#if detailsError}<div class="detail-err">{detailsError}</div>{/if}
      </div>
    {/if}
  {/if}

  {#if offlineDevices.length > 0}
    <div class="stale-bar">
      {#each offlineDevices as dev}
        <span class="stale-chip" title="{dev.serial} ({dev.state})">
          <span class="stale-serial">{shortSerial(dev.serial)}</span>
          <span class="stale-state">{dev.state}</span>
          <button
            class="btn-chip dim"
            onclick={() => handleDisconnectDevice(dev.serial)}
            disabled={disconnectingSerials.has(dev.serial)}
            title="Remove stale device"
          >
            {disconnectingSerials.has(dev.serial) ? "…" : "×"}
          </button>
        </span>
      {/each}
    </div>
  {/if}

  {#if error}
    <div class="error-bar">{error}</div>
  {/if}
</div>

<style>
  .compact-card { padding: 0; overflow: hidden; }
  .card-header {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    width: 100%;
    /*
     * Trim vertical padding so the row containing the 22 px refresh
     * button matches the surrounding text-only compact cards (Memory,
     * Procs, CFC, Services) which sit at ~30–36 px tall. With 0.625rem
     * (8.75 px each side) + a 22 px button, ADB rendered at 41 px,
     * 5–10 px taller than its neighbours and visibly out of rhythm.
     * 0.375rem (5.25 px) brings it down to ~32 px, in line with the rest.
     */
    padding: 0.375rem 0.75rem;
  }
  .header-left {
    display: flex;
    align-items: center;
    gap: 0.375rem;
    flex-shrink: 0;
  }
  .label {
    font-size: 0.6875rem;
    font-weight: 500;
    color: var(--text-secondary);
    text-transform: uppercase;
    letter-spacing: 0.04em;
  }
  .device-list {
    display: flex;
    align-items: center;
    gap: 0.375rem;
    flex: 1;
    min-width: 0;
    overflow-x: auto;
    scrollbar-width: none;
  }
  .device-chip {
    display: inline-flex;
    align-items: center;
    gap: 0.25rem;
    padding: 0.125rem 0.375rem;
    border-radius: 0.25rem;
    background: var(--surface-elevated, rgba(255,255,255,0.05));
    flex-shrink: 0;
  }
  .serial {
    font-size: 0.625rem;
    color: var(--text-secondary);
    white-space: nowrap;
  }
  .btn-chip {
    border: none;
    background: none;
    cursor: pointer;
    font-size: 0.625rem;
    line-height: 1;
    padding: 0.0625rem 0.1875rem;
    border-radius: 0.125rem;
    transition: background 0.15s, color 0.15s;
  }
  .btn-chip.danger {
    color: var(--text-muted);
  }
  .btn-chip.danger:hover {
    color: var(--accent-red);
    background: rgba(255, 80, 80, 0.1);
  }
  .btn-chip.dim {
    color: var(--text-muted);
  }
  .btn-chip.dim:hover {
    color: var(--accent-yellow);
    background: rgba(255, 180, 50, 0.1);
  }
  .btn-chip:disabled {
    opacity: 0.5;
    cursor: default;
  }
  .offline-text {
    flex: 1;
    font-size: 0.6875rem;
    color: var(--text-muted);
  }
  .stale-bar {
    display: flex;
    align-items: center;
    gap: 0.375rem;
    padding: 0.25rem 0.75rem 0.375rem;
    border-top: 1px solid var(--border-dim, rgba(255,255,255,0.06));
  }
  .stale-chip {
    display: inline-flex;
    align-items: center;
    gap: 0.25rem;
    font-size: 0.5625rem;
  }
  .stale-serial {
    color: var(--text-muted);
  }
  .stale-state {
    color: var(--accent-yellow);
    font-style: italic;
  }
  .summary {
    font-size: 0.625rem;
    font-weight: 600;
    padding: 0 0.3125rem;
    border-radius: 0.25rem;
    font-variant-numeric: tabular-nums;
  }
  .summary-ok { color: var(--accent-green); background: rgba(80, 200, 120, 0.12); }
  .summary-bad { color: var(--accent-red); background: rgba(255, 80, 80, 0.14); }

  /* One tile per configured test device; wraps to fill the card width. */
  .tiles {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(4.75rem, 1fr));
    gap: 0.375rem;
    padding: 0.375rem 0.75rem 0.5rem;
    border-top: 1px solid var(--border-dim, rgba(255,255,255,0.06));
  }
  .tile {
    position: relative;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.125rem;
    padding: 0.375rem 0.25rem 0.3125rem;
    border-radius: 0.375rem;
    border: 1px solid var(--border-dim, rgba(255,255,255,0.08));
    background: var(--surface-elevated, rgba(255,255,255,0.03));
    min-width: 0;
  }
  .tile-icon { position: relative; display: inline-flex; line-height: 0; }
  .status-pip {
    position: absolute;
    right: -3px;
    bottom: -1px;
    width: 9px;
    height: 9px;
    border-radius: 50%;
    border: 2px solid var(--bg-secondary, #16161a);
  }
  .tile-name {
    font-size: 0.625rem;
    color: var(--text-primary);
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .tile-status { font-size: 0.5625rem; white-space: nowrap; }

  .tone-up .tile-icon { color: var(--text-secondary); }
  .tone-up .status-pip { background: var(--accent-green); }
  .tone-up .tile-status { color: var(--accent-green); }

  .tone-warn { border-color: rgba(210, 153, 34, 0.5); }
  .tone-warn .tile-icon { color: var(--accent-yellow); }
  .tone-warn .status-pip { background: var(--accent-yellow); }
  .tone-warn .tile-status { color: var(--accent-yellow); }

  .tone-down { border-color: rgba(255, 80, 80, 0.55); background: rgba(255, 80, 80, 0.07); }
  .tone-down .tile-icon { color: var(--accent-red); opacity: 0.75; }
  .tone-down .status-pip { background: var(--accent-red); }
  .tone-down .tile-status { color: var(--accent-red); font-weight: 600; }

  .tile-btn {
    position: absolute;
    top: 0.125rem;
    right: 0.125rem;
    width: 1.5rem;
    height: 1.5rem;
    border: none;
    border-radius: 0.25rem;
    background: rgba(255, 255, 255, 0.06);
    color: var(--text-secondary);
    font-size: 0.75rem;
    line-height: 1;
    cursor: pointer;
  }
  .tile-btn:hover { background: rgba(255, 255, 255, 0.14); color: var(--text-primary); }
  .tile-btn:disabled { opacity: 0.5; cursor: default; }
  /*
   * "→ 5555" pill under the status of a device on a rotating port: in the
   * flow (not the corner) so it never covers the wide tablet icon; amber to
   * flag the unpinned port.
   */
  .pin-btn {
    position: static;
    width: auto;
    height: 1.125rem;
    margin-top: 0.125rem;
    padding: 0 0.375rem;
    font-size: 0.5625rem;
    font-variant-numeric: tabular-nums;
    color: var(--accent-yellow);
    background: rgba(210, 153, 34, 0.14);
  }

  .tile { cursor: pointer; -webkit-tap-highlight-color: transparent; }
  .tile:focus-visible { outline: 2px solid var(--accent-blue, #58a6ff); outline-offset: 1px; }
  .tile-open { box-shadow: inset 0 0 0 1px var(--text-secondary); }

  /* Detail panel under the tiles for the tapped device. */
  .detail {
    margin: 0 0.75rem 0.5rem;
    padding: 0.5rem 0.625rem;
    border-radius: 0.375rem;
    border: 1px solid var(--border-dim, rgba(255,255,255,0.08));
    background: var(--surface-elevated, rgba(255,255,255,0.03));
    font-size: 0.6875rem;
  }
  .detail-head { display: flex; align-items: center; gap: 0.5rem; margin-bottom: 0.375rem; }
  .detail-name { font-weight: 600; color: var(--text-primary); }
  .detail-close {
    margin-left: auto;
    width: 1.75rem;
    height: 1.75rem;
    border: none;
    border-radius: 0.25rem;
    background: rgba(255, 255, 255, 0.06);
    color: var(--text-secondary);
    cursor: pointer;
  }
  .detail-grid {
    display: grid;
    grid-template-columns: max-content 1fr;
    gap: 0.1875rem 0.75rem;
    margin: 0;
  }
  .detail-grid dt { color: var(--text-muted); }
  .detail-grid dd { margin: 0; color: var(--text-primary); overflow-wrap: anywhere; font-variant-numeric: tabular-nums; }
  .detail-dim { color: var(--text-muted); }
  .detail-err { color: var(--accent-red); margin-top: 0.25rem; }
  .tone-text-up { color: var(--accent-green); }
  .tone-text-warn { color: var(--accent-yellow); }
  .tone-text-down { color: var(--accent-red); }
  .screen-on { color: var(--accent-green); }
  .screen-off { color: var(--text-secondary); }
  .screen-doze { color: var(--accent-yellow); }
  .charging { color: var(--accent-green); }

  .error-bar {
    padding: 0.25rem 0.75rem 0.5rem;
    font-size: 0.625rem;
    color: var(--accent-red);
  }
</style>
