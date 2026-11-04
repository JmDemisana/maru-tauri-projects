const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;

const messages = [];
let activeRequest = null;
const $ = (id) => document.getElementById(id);
const messagesNode = $("messages");
const draft = $("draft");
const model = $("model");

function render() {
  messagesNode.replaceChildren();
  if (!messages.length) {
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = "Choose a workspace, then tell Nami what to make.";
    messagesNode.append(empty);
    return;
  }
  for (const message of messages) {
    const node = document.createElement("article");
    node.className = `message ${message.role}`;
    const role = document.createElement("span");
    role.className = "role";
    role.textContent = message.role === "assistant" ? "Nami" : "You";
    const content = document.createElement("div");
    content.textContent = message.content || (message.pending ? "Thinking…" : "");
    node.append(role, content);
    messagesNode.append(node);
  }
  messagesNode.scrollTop = messagesNode.scrollHeight;
}

function setStatus(value) { $("connection-state").textContent = value; }

async function refreshSettings() {
  const settings = await invoke("initial_state");
  model.value = settings.model;
  $("workspace-path").textContent = settings.workspace || "No workspace selected";
  const hasKey = await invoke("has_gateway_key");
  $("key-state").textContent = hasKey ? "Gateway key secured" : "Gateway key needed";
  return hasKey;
}

await listen("nami://stream", ({ payload }) => {
  if (payload.requestId !== activeRequest) return;
  const assistant = messages.at(-1);
  if (payload.kind === "started") setStatus("Nami is replying");
  if (payload.kind === "chunk") assistant.content += payload.content;
  if (payload.kind === "finished") { assistant.pending = false; activeRequest = null; setStatus("Ready"); }
  if (payload.kind === "error") { assistant.content = payload.content; assistant.pending = false; activeRequest = null; setStatus("Needs attention"); }
  render();
});

$("composer").addEventListener("submit", async (event) => {
  event.preventDefault();
  const content = draft.value.trim();
  if (!content || activeRequest) return;
  if (!await refreshSettings()) { $("settings-dialog").showModal(); return; }
  messages.push({ role: "user", content }, { role: "assistant", content: "", pending: true });
  draft.value = "";
  activeRequest = crypto.randomUUID();
  setStatus("Sending to Nami Gateway");
  render();
  try {
    await invoke("send_chat", { request: { requestId: activeRequest, model: model.value, messages: messages.filter((message) => !message.pending) } });
  } catch (error) {
    messages.at(-1).content = String(error);
    messages.at(-1).pending = false;
    activeRequest = null;
    setStatus("Needs attention");
    render();
  }
});

$("new-chat").addEventListener("click", () => { if (!activeRequest) { messages.length = 0; render(); setStatus("Ready"); } });
$("choose-workspace").addEventListener("click", async () => {
  const workspace = await invoke("choose_workspace");
  if (workspace) { await invoke("update_settings", { model: model.value, workspace }); await refreshSettings(); }
});
model.addEventListener("change", () => invoke("update_settings", { model: model.value, workspace: $("workspace-path").textContent === "No workspace selected" ? null : $("workspace-path").textContent }));
$("settings").addEventListener("click", () => $("settings-dialog").showModal());
$("key-form").addEventListener("submit", async (event) => {
  if (event.submitter?.id !== "save-key") return;
  event.preventDefault();
  try { await invoke("save_gateway_key", { key: $("gateway-key").value }); $("gateway-key").value = ""; $("settings-dialog").close(); await refreshSettings(); setStatus("Ready"); }
  catch (error) { setStatus(String(error)); }
});

render();
await refreshSettings();
