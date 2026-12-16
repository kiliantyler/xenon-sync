// The status page's only script: the theme switch, the refresh button, and
// the out-of-date notice once the built feed is older than the page allows.
// It reads nothing from the network.
(() => {
  const root = document.documentElement;
  const key = "xenon-status-theme";
  const stored = (() => {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  })();
  const light = stored ? stored === "light" : matchMedia("(prefers-color-scheme: light)").matches;
  if (light) root.setAttribute("data-xn-theme", "light");

  const label = (button) => {
    const text = root.getAttribute("data-xn-theme") === "light" ? "Switch to dark theme" : "Switch to light theme";
    button.setAttribute("aria-label", text);
    button.setAttribute("data-xn-tooltip", text);
  };

  document.addEventListener("DOMContentLoaded", () => {
    const theme = document.getElementById("status-theme");
    label(theme);
    theme.addEventListener("click", () => {
      const next = root.getAttribute("data-xn-theme") === "light" ? "dark" : "light";
      if (next === "light") root.setAttribute("data-xn-theme", "light");
      else root.removeAttribute("data-xn-theme");
      try {
        localStorage.setItem(key, next);
      } catch {
        // The choice lasts for this page only.
      }
      label(theme);
    });
    document.getElementById("status-refresh").addEventListener("click", () => location.reload());

    const body = document.body;
    if (Date.now() - Date.parse(body.dataset.generatedAt) > Number(body.dataset.staleAfter)) {
      body.setAttribute("data-stale", "");
      document.getElementById("status-stale").hidden = false;
      const headline = document.getElementById("status-headline");
      headline.textContent = headline.dataset.staleText;
    }
  });
})();
