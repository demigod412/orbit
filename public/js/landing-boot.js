(() => {
  "use strict";
  try {
    const settings = JSON.parse(localStorage.getItem("orbit-finance-v2"))?.settings;
    if (settings?.name) {
      document.querySelectorAll("[data-site-name]").forEach((label) => { label.textContent = settings.name; });
      document.title = settings.name + " · Wallet-informed lending and automated strategies";
    }
    if (settings?.logo?.startsWith("data:image/")) {
      document.querySelectorAll(".site-mark").forEach((mark) => {
        const image = new Image();
        image.src = settings.logo;
        image.alt = "";
        image.addEventListener("load", () => mark.replaceChildren(image));
      });
    }
    if (settings?.favicon?.startsWith("data:image/")) document.querySelector("#landing-favicon").href = settings.favicon;
  } catch {
    // Keep the default branding when browser storage is unavailable.
  }
})();
