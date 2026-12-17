"use strict";

const byId = (id) => document.getElementById(id);
const form = byId("options");
const command = byId("command");
const url = byId("url");
const explain = byId("explain");
const access = byId("access");
const copyCommand = document.querySelector('[data-copy="command"]');

function updatePreview() {
  const name = byId("name").value;
  const port = byId("port").value;
  const protocol = byId("protocol").value;
  const ttl = byId("ttl").value;
  const password = byId("password").checked;

  // Mirror the CLI's accepted DNS labels. Never put unvalidated input in a shell command.
  const portValid = /^[0-9]{1,5}$/.test(port) && Number(port) >= 1 && Number(port) <= 65535;
  const nameValid = !name || /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/.test(name);
  byId("name").setAttribute("aria-invalid", String(!nameValid));
  byId("port").setAttribute("aria-invalid", String(!portValid));
  copyCommand.disabled = !portValid || !nameValid;

  if (copyCommand.disabled) {
    command.textContent = "Check your settings";
    url.textContent = "";
    explain.textContent = portValid ? "" : "Use a port between 1 and 65535.";
    access.textContent = nameValid ? "" : "Use 1–40 lowercase letters, digits or interior hyphens. Leave the name empty for a temporary URL.";
    return;
  }

  const parts = ["picoport", protocol, Number(port)];
  if (name) parts.push("--name", name);
  if (ttl) parts.push("--ttl", ttl);
  if (password) parts.push("--password");
  command.textContent = parts.join(" ");
  url.textContent = "https://picoport-" + (name || "<id>") + ".example.com";
  explain.textContent = name
    ? "Your account keeps this name between sessions."
    : "A dynamic relay generates a temporary address and removes it when you stop.";
  access.textContent = password
    ? "The CLI prompts for a visitor password. Use picoport as the visitor username."
    : "Anyone with the URL can reach the app.";
  if (protocol === "https") access.textContent += " Your app needs a trusted TLS certificate for 127.0.0.1.";
}

form.addEventListener("input", updatePreview);
form.addEventListener("submit", (event) => event.preventDefault());
window.addEventListener("pageshow", updatePreview);
updatePreview();

const exampleButton = document.querySelector('[data-copy="example"]');
for (const snippet of document.querySelectorAll(".snippet pre")) {
  const button = exampleButton.cloneNode(true);
  button.dataset.copy = snippet.id;
  button.title = "Copy to clipboard";
  button.setAttribute("aria-label", "Copy " + snippet.id + " commands");
  snippet.after(button);
}

let statusTimer;
const statusBox = byId("status");
function notify(text) {
  clearTimeout(statusTimer);
  statusBox.textContent = text;
  statusTimer = setTimeout(() => { statusBox.textContent = ""; }, 3000);
}

for (const button of document.querySelectorAll("[data-copy]")) {
  const source = byId(button.dataset.copy);
  const icon = button.querySelector("use");
  let reset;
  button.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(source.textContent);
    } catch {
      // Text inside a collapsed prompt preview cannot be selected.
      const details = source.closest("details");
      const wasClosed = details && !details.open;
      if (wasClosed) details.open = true;
      const selection = window.getSelection();
      selection.selectAllChildren(source);
      let copied = false;
      try {
        copied = document.execCommand("copy");
      } catch {
        // Keep the text selected for a manual copy.
      }
      if (!copied) {
        source.scrollIntoView({ block: "center" });
        notify("Text selected. Press Ctrl+C or ⌘C to copy.");
        return;
      }
      selection.removeAllRanges();
      if (wasClosed) details.open = false;
    }
    notify(source.id === "agent-prompt" ? "Prompt copied. Paste it into your coding agent." : "Copied to clipboard");
    icon.setAttribute("href", "#check");
    button.classList.add("done");
    clearTimeout(reset);
    reset = setTimeout(() => {
      button.classList.remove("done");
      icon.setAttribute("href", "#copy");
    }, 1700);
  });
}
