// Runs before the page is drawn, so the chosen colors never flash.
{
  const root = document.documentElement;
  const system = matchMedia("(prefers-color-scheme: dark)");
  let chosen = null;
  try { chosen = localStorage.getItem("theme"); } catch {}
  const apply = () => {
    const dark = chosen ? chosen === "dark" : system.matches;
    root.dataset.theme = dark ? "dark" : "light";
    document.getElementById("theme")?.setAttribute("aria-checked", String(dark));
  };
  // Samsung Internet's installed apps set off a Play Protect warning and can't ask about notifications.
  // With this manifest it adds a plain Home screen icon instead, which opens in the browser, where both are fine.
  if (/SamsungBrowser/.test(navigator.userAgent) && !matchMedia("(display-mode: standalone)").matches) {
    root.dataset.samsung = "";
    const link = document.querySelector("link[rel=manifest]");
    if (link) link.href = "/samsung.webmanifest";
  }
  apply();
  system.addEventListener("change", apply);
  addEventListener("DOMContentLoaded", () => {
    apply();
    document.getElementById("theme").addEventListener("click", () => {
      chosen = root.dataset.theme === "dark" ? "light" : "dark";
      try { localStorage.setItem("theme", chosen); } catch {}
      apply();
    });
  });
}
