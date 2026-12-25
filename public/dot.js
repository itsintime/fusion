(function () {
  if (window.__fusionDot) return;
  window.__fusionDot = true;

  var STORAGE_KEY = "fusion-dot-open";
  var OPEN_INTERVAL_MS = 4000;
  var CLOSED_INTERVAL_MS = 20000;

  var isMindmap = location.pathname.startsWith("/mindmap");
  var pageLabel = isMindmap ? "导图" : "看板";
  var projectParam = new URLSearchParams(location.search).get("project") || "";
  var contextLabel = projectParam ? pageLabel + " · " + projectParam : pageLabel + " · 全局";

  var isOpen = readOpenState();
  var sending = false;
  var lastRenderedKey = null;
  var timerId = null;

  function readOpenState() {
    try {
      return localStorage.getItem(STORAGE_KEY) === "1";
    } catch {
      return false;
    }
  }

  function writeOpenState(open) {
    try {
      localStorage.setItem(STORAGE_KEY, open ? "1" : "0");
    } catch {
      // ignore storage errors
    }
  }

  function getAuthHeaders(extra) {
    var headers = new Headers(extra || {});
    var tokenMeta = document.querySelector('meta[name="fusion-token"]');
    var token = tokenMeta ? tokenMeta.getAttribute("content") : "";
    if (token) headers.set("X-Fusion-Token", token);
    var ownerMeta = document.querySelector('meta[name="fusion-owner"]');
    var owner = ownerMeta ? ownerMeta.getAttribute("content") : "";
    if (owner) headers.set("X-Fusion-Owner", owner);
    return headers;
  }

  function formatTime(iso) {
    if (!iso) return "";
    var d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    var hh = String(d.getHours()).padStart(2, "0");
    var mm = String(d.getMinutes()).padStart(2, "0");
    var now = new Date();
    var sameDay =
      d.getFullYear() === now.getFullYear() &&
      d.getMonth() === now.getMonth() &&
      d.getDate() === now.getDate();
    if (sameDay) return hh + ":" + mm;
    return (d.getMonth() + 1) + "/" + d.getDate() + " " + hh + ":" + mm;
  }

  function isDotAgent(agent) {
    if (!agent || agent.status === "offline") return false;
    var id = String(agent.id || "");
    var name = String(agent.name || "");
    return /dot/i.test(id) || /dot/i.test(name);
  }

  function isDotMessage(msg) {
    if (!msg) return false;
    return msg.from_agent_id === "dot" || msg.to_agent_id === "dot";
  }

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  function mount() {
    if (document.getElementById("fusion-dot")) return;

    var root = el("div", isOpen ? "is-open" : "is-closed");
    root.id = "fusion-dot";
    if (isMindmap || document.querySelector(".mm-zoom-dock")) {
      root.classList.add("fd-above-dock");
    }

    // Panel
    var panel = el("section", "fd-panel");
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-label", "Dot 监督助手对话窗");

    var header = el("div", "fd-header");
    var headerInfo = el("div", "fd-header-info");
    var titleRow = el("div", "fd-title-row");
    titleRow.appendChild(el("span", "fd-title", "Dot 监督助手"));
    var ctx = el("span", "fd-context", contextLabel);
    ctx.title = contextLabel;
    titleRow.appendChild(ctx);

    var statusRow = el("div", "fd-status-row");
    var statusDot = el("span", "fd-status-dot");
    var statusText = el("span", "", "未接入 · 消息会保留");
    statusRow.appendChild(statusDot);
    statusRow.appendChild(statusText);

    headerInfo.appendChild(titleRow);
    headerInfo.appendChild(statusRow);

    var minBtn = el("button", "fd-min-btn", "—");
    minBtn.type = "button";
    minBtn.title = "收起（Esc）";
    minBtn.setAttribute("aria-label", "收起 Dot 对话窗");

    header.appendChild(headerInfo);
    header.appendChild(minBtn);

    var messagesEl = el("div", "fd-messages");
    messagesEl.setAttribute("aria-live", "polite");

    var errorEl = el("div", "fd-error");
    errorEl.hidden = true;

    var composer = el("form", "fd-composer");
    var input = el("textarea", "fd-input");
    input.rows = 1;
    input.placeholder = "给 Dot 留言（Enter 发送，Shift+Enter 换行）";
    input.setAttribute("aria-label", "给 Dot 的消息");

    var sendBtn = el("button", "fd-send", "发送");
    sendBtn.type = "submit";

    composer.appendChild(input);
    composer.appendChild(sendBtn);

    panel.appendChild(header);
    panel.appendChild(messagesEl);
    panel.appendChild(errorEl);
    panel.appendChild(composer);

    // Floating button
    var fab = el("button", "fd-fab", "Dot");
    fab.type = "button";
    fab.title = "打开 Dot 监督助手对话窗";
    fab.setAttribute("aria-label", "切换 Dot 对话窗");
    fab.setAttribute("aria-expanded", isOpen ? "true" : "false");

    var fabDot = el("span", "fd-fab-dot");
    var badge = el("span", "fd-badge", "0");
    badge.hidden = true;
    fab.appendChild(fabDot);
    fab.appendChild(badge);

    root.appendChild(panel);
    root.appendChild(fab);
    document.body.appendChild(root);

    function showError(msg) {
      if (!msg) {
        errorEl.textContent = "";
        errorEl.hidden = true;
        return;
      }
      errorEl.textContent = msg;
      errorEl.hidden = false;
    }

    function setOnline(online) {
      statusDot.classList.toggle("is-online", online);
      fabDot.classList.toggle("is-online", online);
      statusText.textContent = online ? "在线" : "未接入 · 消息会保留";
    }

    function setBadge(count) {
      if (count > 0) {
        badge.textContent = count > 99 ? "99+" : String(count);
        badge.hidden = false;
      } else {
        badge.textContent = "0";
        badge.hidden = true;
      }
    }

    function autoResize() {
      input.style.height = "auto";
      input.style.height = Math.min(input.scrollHeight, 96) + "px";
    }

    function renderMessages(list) {
      var sorted = list
        .slice()
        .sort(function (a, b) {
          return String(a.created_at || "").localeCompare(String(b.created_at || ""));
        });

      var key = sorted
        .map(function (m) {
          return m.id + ":" + (Array.isArray(m.read_by) ? m.read_by.length : 0);
        })
        .join("|");

      if (key === lastRenderedKey) return;
      var wasNearBottom =
        messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 64;
      lastRenderedKey = key;

      messagesEl.textContent = "";

      if (sorted.length === 0) {
        var empty = el(
          "div",
          "fd-empty",
          "Dot 尚未回复。Dot 接入后会通过 fusion_read_messages 读取这里的消息，并用 fusion_send_message 回复给 human。"
        );
        messagesEl.appendChild(empty);
        return;
      }

      for (var i = 0; i < sorted.length; i++) {
        var m = sorted[i];
        var fromHuman = m.from_agent_id === "human";
        var item = el("div", "fd-msg " + (fromHuman ? "is-human" : "is-dot"));
        var bubble = el("div", "fd-bubble", String(m.body || ""));
        var who = fromHuman ? "我" : "Dot";
        var time = formatTime(m.created_at);
        var meta = el("div", "fd-meta", time ? who + " · " + time : who);
        item.appendChild(bubble);
        item.appendChild(meta);
        messagesEl.appendChild(item);
      }

      if (wasNearBottom || !messagesEl.dataset.fdInit) {
        messagesEl.scrollTop = messagesEl.scrollHeight;
        messagesEl.dataset.fdInit = "1";
      }
    }

    async function ackUnread(messages) {
      var ids = [];
      for (var i = 0; i < messages.length; i++) {
        var m = messages[i];
        var readBy = Array.isArray(m.read_by) ? m.read_by : [];
        if (m.from_agent_id === "dot" && !readBy.includes("human")) {
          ids.push(m.id);
        }
      }
      if (ids.length === 0) return;
      try {
        await fetch("/api/messages/ack", {
          method: "POST",
          headers: getAuthHeaders({ "Content-Type": "application/json" }),
          body: JSON.stringify({ agent_id: "human", message_ids: ids }),
        });
      } catch {
        // ignore ack failure silently
      }
    }

    async function poll() {
      if (document.hidden) return;
      try {
        var [msgRes, agentRes] = await Promise.all([
          fetch("/api/messages?agent_id=human&limit=100", {
            method: "GET",
            headers: getAuthHeaders(),
          }),
          fetch("/api/agents", {
            method: "GET",
            headers: getAuthHeaders(),
          }),
        ]);

        if (msgRes.status === 401 || agentRes.status === 401) {
          showError("认证失效，请刷新页面");
          return;
        }

        if (msgRes.ok) {
          var msgData = await msgRes.json();
          var all = Array.isArray(msgData.messages) ? msgData.messages : [];
          var thread = all.filter(isDotMessage);

          renderMessages(thread);

          if (isOpen) {
            setBadge(0);
            await ackUnread(thread);
          } else {
            var unreadCount = 0;
            for (var i = 0; i < thread.length; i++) {
              var m = thread[i];
              var readBy = Array.isArray(m.read_by) ? m.read_by : [];
              if (m.from_agent_id === "dot" && !readBy.includes("human")) {
                unreadCount++;
              }
            }
            setBadge(unreadCount);
          }
          showError("");
        } else {
          showError("读取消息失败（HTTP " + msgRes.status + "）");
        }

        if (agentRes.ok) {
          var agentData = await agentRes.json();
          var agents = Array.isArray(agentData.agents) ? agentData.agents : [];
          setOnline(agents.some(isDotAgent));
        }
      } catch {
        showError("无法连接本地 Fusion Hub");
      }
    }

    function schedulePoll() {
      if (timerId != null) {
        clearInterval(timerId);
        timerId = null;
      }
      var interval = isOpen ? OPEN_INTERVAL_MS : CLOSED_INTERVAL_MS;
      timerId = setInterval(poll, interval);
    }

    function setOpen(next) {
      isOpen = !!next;
      writeOpenState(isOpen);
      root.classList.toggle("is-open", isOpen);
      root.classList.toggle("is-closed", !isOpen);
      fab.setAttribute("aria-expanded", isOpen ? "true" : "false");
      if (isOpen) {
        setBadge(0);
        messagesEl.scrollTop = messagesEl.scrollHeight;
        poll();
        setTimeout(function () {
          input.focus();
        }, 40);
      }
      schedulePoll();
    }

    async function sendMessage() {
      if (sending) return;
      var text = input.value.trim();
      if (!text) return;

      sending = true;
      sendBtn.disabled = true;
      showError("");

      var subject = "[" + pageLabel + "·" + (projectParam || "全局") + "]";
      try {
        var res = await fetch("/api/messages", {
          method: "POST",
          headers: getAuthHeaders({ "Content-Type": "application/json" }),
          body: JSON.stringify({
            from_agent_id: "human",
            to_agent_id: "dot",
            kind: "question",
            subject: subject,
            body: text,
          }),
        });

        if (res.status === 401) {
          showError("认证失效，请刷新页面");
          return;
        }
        if (!res.ok) {
          var errData = null;
          try {
            errData = await res.json();
          } catch {
            errData = null;
          }
          showError(
            (errData && errData.error) ? String(errData.error) : ("发送失败（HTTP " + res.status + "）")
          );
          return;
        }

        input.value = "";
        autoResize();
        lastRenderedKey = null;
        await poll();
        messagesEl.scrollTop = messagesEl.scrollHeight;
      } catch {
        showError("发送失败，请检查本地服务是否在线");
      } finally {
        sending = false;
        sendBtn.disabled = false;
        input.focus();
      }
    }

    fab.addEventListener("click", function () {
      setOpen(!isOpen);
    });

    minBtn.addEventListener("click", function () {
      setOpen(false);
    });

    composer.addEventListener("submit", function (e) {
      e.preventDefault();
      sendMessage();
    });

    input.addEventListener("input", autoResize);

    input.addEventListener("keydown", function (e) {
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        sendMessage();
      }
    });

    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape" && isOpen) {
        setOpen(false);
        fab.focus();
      }
    });

    document.addEventListener("visibilitychange", function () {
      if (!document.hidden) poll();
    });

    poll();
    schedulePoll();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", mount);
  } else {
    mount();
  }
})();
