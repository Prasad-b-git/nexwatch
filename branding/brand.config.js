/**
 * NexWatch Brand Configuration
 * ─────────────────────────────
 * Change ONLY this file to rebrand the entire product.
 * Both Beszel and Uptime Kuma build scripts import/read this file.
 *
 * After editing, rebuild both frontends:
 *   cd beszel-main/internal/site && npm run build
 *   cd uptime-kuma-master && npm run build
 */

const brand = {
  /** Product display name — appears in titles, headers, emails */
  name: "NexWatch",

  /** Short tagline shown on the overview/landing page */
  tagline: "Unified Infrastructure & Uptime Monitoring",

  /**
   * Color palette (CSS HSL values, no "hsl()" wrapper — used in Tailwind & SCSS)
   * Primary is used for CTAs, active states, charts.
   * Accent is used for hover highlights.
   */
  colors: {
    primary: "214 90% 54%",        // #1a7bff — vivid blue
    primaryFg: "0 0% 100%",        // white text on primary
    accent: "214 90% 46%",         // darker blue for hover
    success: "142 71% 45%",        // green — "up" status
    danger: "0 72% 51%",           // red — "down" / alert
    warning: "38 92% 50%",         // amber — degraded

    /** Uptime Kuma SCSS overrides (hex required by Bootstrap-based SCSS) */
    scss: {
      primary: "#1a7bff",
      highlight: "#3d8fff",
      highlightWhite: "#e8f1ff",
    },
  },

  /** Favicon & logo paths relative to each app's public/ folder */
  favicon: {
    svg: "/icon.svg",       // served as /icon.svg by both apps
    png: "/icon.png",       // fallback for Apple touch icon
  },

  /**
   * The central server public domain.
   * Used in RUNBOOK, proxy config, and the overview page.
   * Include scheme; no trailing slash.
   */
  domain: "https://monitor.example.com",

  /** Paths under the domain */
  paths: {
    overview: "/",          // unified landing/overview page
    infra: "/infra/",       // Beszel hub
    uptime: "/uptime/",     // Uptime Kuma
  },

  /** Beszel hub internal address (docker-compose service name) */
  beszelInternalAddr: "http://beszel:8090",

  /** Uptime Kuma internal address */
  kumaInternalAddr: "http://uptime-kuma:3001",

  /** Authelia SSO internal address */
  autheliaInternalAddr: "http://authelia:9091",
};

module.exports = brand;
// ESM default export alias so both CJS and ESM consumers work
if (typeof exports !== "undefined") exports.default = brand;
