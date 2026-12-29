<script lang="ts">
  /**
   * AdbDeviceIcon.svelte — a device silhouette for the ADB card, drawn with
   * currentColor so the tile's status colour carries through.
   *
   * phone-stylus: Galaxy Note / S Ultra (S Pen beside the body);
   * pixel: the camera bar across the back; tablet: landscape slab;
   * emulator: a monitor.
   */
  import type { AdbDeviceIconKind } from "$lib/types";

  let { kind, size = 26 }: { kind: AdbDeviceIconKind; size?: number } = $props();
</script>

<svg
  width={size}
  height={size}
  viewBox="0 0 24 24"
  fill="none"
  stroke="currentColor"
  stroke-width="1.6"
  stroke-linecap="round"
  stroke-linejoin="round"
  aria-hidden="true"
>
  {#if kind === "tablet"}
    <rect x="2" y="5" width="20" height="14" rx="2" />
    <circle cx="19.5" cy="12" r="0.6" fill="currentColor" stroke="none" />
  {:else if kind === "emulator"}
    <rect x="3" y="4" width="18" height="12" rx="1.5" />
    <path d="M9 20h6M12 16v4" />
    <rect x="10" y="6.5" width="4" height="7" rx="0.8" stroke-width="1.2" />
  {:else if kind === "pixel"}
    <rect x="6" y="2" width="12" height="20" rx="3" />
    <rect x="6" y="5.5" width="12" height="3" fill="currentColor" fill-opacity="0.45" stroke="none" />
    <circle cx="9" cy="7" r="0.9" fill="currentColor" stroke="none" />
  {:else if kind === "phone-stylus"}
    <rect x="4" y="2" width="12" height="20" rx="1.5" />
    <path d="M8.5 4.5h3" />
    <path d="M19.5 3.5v14l-0.75 2.5-0.75-2.5v-14z" stroke-width="1.3" />
  {:else}
    <rect x="6" y="2" width="12" height="20" rx="2.5" />
    <path d="M10.5 4.5h3" />
    <path d="M10.5 19.5h3" />
  {/if}
</svg>
