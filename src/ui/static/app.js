// rulecast ui (experimental). Plain script, no dependency, no build step.
// Every string from the server is rendered as text: elements are built with createElement and text nodes only.
"use strict";

(function (root) {
  // ---------------------------------------------------------------------------------------------------------------
  // Pure helpers (no DOM access; unit-tested in node)
  // ---------------------------------------------------------------------------------------------------------------

  /** Attributes the renderer may set. Anything else (on*, href, src, style, ...) is dropped. */
  var SAFE_ATTRS = ["class", "type", "value", "title", "placeholder", "name", "id", "for", "role", "colspan", "min", "max", "step", "aria-label"];

  /** An element description: `h("td", {class: "x"}, ["text", h(...)])`. Strings become text nodes. */
  function h(tag, props, children) {
    return { tag: String(tag), props: props || {}, children: children === undefined ? [] : [].concat(children) };
  }

  /** Builds DOM nodes from a description using only createElement, createTextNode and setAttribute. */
  function render(doc, desc) {
    if (desc === null || desc === undefined || desc === false) return doc.createTextNode("");
    if (typeof desc !== "object") return doc.createTextNode(String(desc));
    var el = doc.createElement(desc.tag);
    var props = desc.props;
    for (var key in props) {
      if (!Object.prototype.hasOwnProperty.call(props, key)) continue;
      var v = props[key];
      if (v === undefined || v === null || v === false) continue;
      if (key === "onClick" || key === "onChange" || key === "onSubmit") {
        el.addEventListener(key.slice(2).toLowerCase(), v);
      } else if (key === "checked" || key === "selected" || key === "disabled") {
        el[key] = true;
      } else if (SAFE_ATTRS.indexOf(key) !== -1) {
        el.setAttribute(key, String(v));
      }
    }
    for (var i = 0; i < desc.children.length; i++) el.appendChild(render(doc, desc.children[i]));
    return el;
  }

  /** Replaces the children of `el` with the rendered description(s). */
  function mount(doc, el, descs) {
    while (el.firstChild) el.removeChild(el.firstChild);
    var list = [].concat(descs);
    for (var i = 0; i < list.length; i++) el.appendChild(render(doc, list[i]));
  }

  /** Line diff (LCS) of two texts: [{op: " " | "-" | "+", text}]. Large inputs fall back to a plain before/after. */
  function lineDiff(a, b) {
    var x = String(a).split(/\r?\n/);
    var y = String(b).split(/\r?\n/);
    var out = [];
    var i;
    var j;
    if (x.length * y.length > 4000000) {
      for (i = 0; i < x.length; i++) out.push({ op: "-", text: x[i] });
      for (j = 0; j < y.length; j++) out.push({ op: "+", text: y[j] });
      return out;
    }
    var n = x.length;
    var m = y.length;
    var t = [];
    for (i = 0; i <= n; i++) t.push(new Uint32Array(m + 1));
    for (i = n - 1; i >= 0; i--) {
      for (j = m - 1; j >= 0; j--) t[i][j] = x[i] === y[j] ? t[i + 1][j + 1] + 1 : Math.max(t[i + 1][j], t[i][j + 1]);
    }
    i = 0;
    j = 0;
    while (i < n && j < m) {
      if (x[i] === y[j]) {
        out.push({ op: " ", text: x[i] });
        i++;
        j++;
      } else if (t[i + 1][j] >= t[i][j + 1]) {
        out.push({ op: "-", text: x[i++] });
      } else {
        out.push({ op: "+", text: y[j++] });
      }
    }
    while (i < n) out.push({ op: "-", text: x[i++] });
    while (j < m) out.push({ op: "+", text: y[j++] });
    return out;
  }

  /** One-line summary of a plan step. */
  function stepText(s) {
    switch (s.op) {
      case "copy-dir": return "copy " + s.from + " -> " + s.to;
      case "verify": return "verify " + s.path;
      case "backup-dir": return "back up " + s.from + " -> " + s.to;
      case "delete-dir": return "remove " + s.path;
      case "set-override": return "set " + s.name + " in " + s.file + ": " + String(s.from) + " -> " + String(s.to);
      case "archive": return "archive " + s.from + " -> " + s.to;
      case "unarchive": return "unarchive " + s.from + " -> " + s.to;
      default: return String(s.op);
    }
  }

  function diagText(d) {
    return d.code + ": " + d.message + (d.path ? " (" + d.path + ")" : "") + (d.hint ? " - hint: " + d.hint : "");
  }

  /**
   * Description of a table: `cols` header strings, `rows` arrays of cells (strings or descriptions). The table sits in
   * its own scroll container, so a wide table never makes the page scroll sideways.
   */
  function table(cols, rows) {
    return h("div", { class: "table-wrap" }, h("table", {}, [
      h("thead", {}, h("tr", {}, cols.map(function (c) { return h("th", {}, c); }))),
      h("tbody", {}, rows.map(function (r) { return h("tr", {}, r.map(function (c) { return h("td", {}, c); })); })),
    ]));
  }

  /** Form fields each action uses; "allowTracked" is shown for every action. */
  var ACTION_FIELDS = {
    move: ["to", "replace"],
    copy: ["to", "replace"],
    disable: ["in", "via"],
    enable: ["in"],
  };

  /** Whether the field `name` belongs on the Change form for `action`. */
  function fieldShown(action, name) {
    if (name === "allowTracked") return true;
    return (ACTION_FIELDS[action] || []).indexOf(name) !== -1;
  }

  var helpers = { h: h, render: render, mount: mount, lineDiff: lineDiff, stepText: stepText, diagText: diagText, table: table, fieldShown: fieldShown };
  root.RulecastUi = helpers;

  if (typeof document === "undefined" || typeof window === "undefined" || !document.getElementById("app")) return;

  // ---------------------------------------------------------------------------------------------------------------
  // The page
  // ---------------------------------------------------------------------------------------------------------------

  var app = document.getElementById("app");
  var statusEl = document.getElementById("status");
  var repoSel = document.getElementById("repo");
  var tabsEl = document.getElementById("tabs");
  var stopBtn = document.getElementById("stop");
  var state = { token: null, repos: [], repo: null, tab: "skills", stopped: false };
  var TABS = [["skills", "Skills"], ["doctor", "Doctor"], ["cost", "Cost"], ["usage", "Usage"], ["runs", "Backups"]];

  function show(descs) { mount(document, app, descs); }
  function setStatus(text, isError) {
    statusEl.textContent = text || "";
    statusEl.className = isError ? "status error" : "status";
  }

  function call(method, path, body) {
    var headers = { "X-Rulecast-Token": state.token || "" };
    var init = { method: method, headers: headers, cache: "no-store", credentials: "omit", redirect: "error" };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    return fetch(path, init).then(function (r) {
      var type = r.headers.get("Content-Type") || "";
      var read = type.indexOf("application/json") === 0 ? r.json() : r.text();
      return read.then(function (doc) { return { status: r.status, doc: doc }; });
    });
  }

  /** GET/POST that resolves with the envelope's data, or rejects with an Error carrying the envelope. */
  function api(method, path, body) {
    return call(method, path, body).then(function (r) {
      if (typeof r.doc === "string") return r.status === 200 ? r.doc : Promise.reject(new Error("HTTP " + r.status));
      if (r.doc && r.doc.ok) return r.doc.data;
      var e = new Error(r.doc && r.doc.error ? r.doc.error.code + ": " + r.doc.error.message : "HTTP " + r.status);
      e.doc = r.doc;
      e.status = r.status;
      return Promise.reject(e);
    });
  }

  function q(path, params) {
    var parts = [];
    for (var k in params) if (params[k] !== undefined && params[k] !== null && params[k] !== "") parts.push(encodeURIComponent(k) + "=" + encodeURIComponent(params[k]));
    return parts.length ? path + "?" + parts.join("&") : path;
  }

  function fail(err) {
    if (state.stopped) return;
    setStatus(err && err.message ? err.message : String(err), true);
    if (err && err.status === 401) setStatus("The session has ended. Start `rulecast ui` again.", true);
  }

  function renderTabs() {
    mount(document, tabsEl, TABS.map(function (t) {
      return h("button", { type: "button", class: t[0] === state.tab ? "tab active" : "tab", onClick: function () { state.tab = t[0]; renderTabs(); route(); } }, t[1]);
    }));
  }

  function renderRepos() {
    mount(document, repoSel, [h("option", { value: "" }, "(start folder)")].concat(state.repos.map(function (r) {
      return h("option", { value: r.id, selected: r.id === state.repo }, r.root);
    })));
  }

  function route() {
    setStatus("");
    if (state.tab === "skills") return viewSkills();
    if (state.tab === "doctor") return viewDoctor();
    if (state.tab === "cost") return viewCost(200000);
    if (state.tab === "usage") return viewUsage("30d");
    if (state.tab === "runs") return viewRuns();
  }

  // ---- skills list and detail ------------------------------------------------------------------------------------

  function viewSkills() {
    show(h("p", {}, "Loading..."));
    api("GET", q("/api/inventory", { repo: state.repo })).then(function (doc) {
      var rows = doc.skills.map(function (s) {
        return [
          h("button", { type: "button", class: "link", onClick: function () { viewSkill(s.id); } }, s.name),
          s.scope,
          s.override === "on" ? "on" : s.override,
          String(s.listingChars),
          s.shadowedBy ? "shadowed" : "",
          s.writable ? "yes" : "no",
        ];
      });
      show([
        h("h2", {}, "Skills (" + doc.skills.length + ")"),
        h("p", { class: "muted" }, "Resolved for " + doc.cwd),
        table(["Name", "Scope", "Override", "Listing chars", "", "Writable"], rows),
        doc.diagnostics.length ? h("ul", { class: "diags" }, doc.diagnostics.map(function (d) { return h("li", { class: d.severity }, diagText(d)); })) : null,
      ]);
    }, fail);
  }

  /** Skill detail; `notice` (optional) is shown in the plan box, e.g. the result of an apply. */
  function viewSkill(id, notice) {
    if (!notice) show(h("p", {}, "Loading..."));
    return api("GET", q("/api/skills/" + id, { repo: state.repo })).then(function (doc) {
      var w = doc.winner;
      var mdBox = h("pre", { class: "md", id: "md" });
      var copies = [w].concat(doc.shadowed);
      show([
        h("p", {}, h("button", { type: "button", class: "link", onClick: viewSkills }, "< all skills")),
        h("h2", {}, doc.name),
        h("p", {}, "Visibility: " + doc.visibility + ", override: " + doc.override + (doc.overrideFrom ? " (from " + doc.overrideFrom + ")" : "")),
        h("h3", {}, "Copies (winner first)"),
        table(["Scope", "Folder", "Hash", "Files", ""], copies.map(function (e, i) {
          return [
            e.scope,
            e.dir,
            e.hash ? e.hash.slice(0, 19) : "-",
            String(e.files.length),
            h("span", {}, [
              h("button", { type: "button", onClick: function () { showMd(e.id); } }, "SKILL.md"),
              i > 0 ? h("button", { type: "button", onClick: function () { compare(w.id, e.id); } }, "Compare with winner") : null,
            ]),
          ];
        })),
        w.description !== undefined ? h("p", { class: "desc" }, w.description) : h("p", { class: "muted" }, "No description."),
        h("h3", {}, "Files"),
        table(["Path", "Size", "Hash"], w.files.map(function (f) { return [f.path, String(f.size), f.hash.slice(0, 19)]; })),
        actionForm(w),
        h("div", { id: "plan" }),
        mdBox,
      ]);
      syncFields(document.querySelector("form.actions"));
      if (notice) mount(document, planBox(), notice);
    }, fail);
  }

  function showMd(id) {
    api("GET", "/api/skills/" + id + "/skill-md").then(function (text) {
      var el = document.getElementById("md");
      el.textContent = text;
    }, fail);
  }

  function compare(a, b) {
    Promise.all([api("GET", "/api/skills/" + a + "/skill-md"), api("GET", "/api/skills/" + b + "/skill-md")]).then(function (t) {
      var el = document.getElementById("md");
      mount(document, el, lineDiff(t[1], t[0]).map(function (l) {
        return h("span", { class: l.op === "+" ? "add" : l.op === "-" ? "del" : "same" }, l.op + " " + l.text + "\n");
      }));
    }, fail);
  }

  /** Shows only the fields the selected action uses (each field's label has class `f-<name>`). */
  function syncFields(form) {
    if (!form) return;
    var action = form.elements.action.value;
    ["to", "in", "via", "replace", "allowTracked"].forEach(function (name) {
      var label = form.querySelector(".f-" + name);
      if (label) label.hidden = !fieldShown(action, name);
    });
  }

  function actionForm(entry) {
    var targets = [h("option", { value: "personal" }, "personal (~/.claude/skills)")].concat(state.repos.map(function (r) {
      return h("option", { value: "project:" + r.id }, "project: " + r.root);
    }));
    var form = h("form", { class: "actions", onSubmit: function (ev) {
      ev.preventDefault();
      var f = ev.target;
      var action = f.elements.action.value;
      var body = { action: action, entry: entry.id, allowTracked: f.elements.allowTracked.checked };
      if (action === "move" || action === "copy") {
        var to = f.elements.to.value;
        body.to = to === "personal" ? { scope: "personal" } : { scope: "project", repo: to.slice("project:".length) };
        body.replace = f.elements.replace.checked;
      } else {
        if (f.elements["in"].value) body["in"] = f.elements["in"].value;
        if (action === "disable") body.via = f.elements.via.value;
      }
      planAndConfirm(body, function (notice) { return viewSkill(entry.id, notice); });
    }, onChange: function (ev) { if (ev.target && ev.target.name === "action") syncFields(ev.currentTarget); } }, [
      h("h3", {}, "Change"),
      h("label", {}, ["Action ", h("select", { name: "action" }, ["move", "copy", "disable", "enable"].map(function (a) { return h("option", { value: a }, a); }))]),
      h("label", { class: "f-to" }, ["To ", h("select", { name: "to" }, targets)]),
      h("label", { class: "f-in" }, ["In ", h("select", { name: "in" }, [
        h("option", { value: "" }, entry.repo ? "default (project)" : "default (personal)"),
        h("option", { value: "personal" }, "personal"),
        h("option", { value: "project" }, "project"),
      ])]),
      h("label", { class: "f-via" }, ["Via ", h("select", { name: "via" }, [h("option", { value: "override" }, "override"), h("option", { value: "archive" }, "archive")])]),
      h("label", { class: "f-replace" }, [h("input", { type: "checkbox", name: "replace" }), " replace"]),
      h("label", { class: "f-allowTracked" }, [h("input", { type: "checkbox", name: "allowTracked" }), " allow git-tracked files"]),
      h("button", { type: "submit" }, "Plan"),
      h("p", { class: "muted" }, "Planning writes nothing. You see the plan and confirm it before anything changes."),
    ]);
    return form;
  }

  // ---- plan and confirm ------------------------------------------------------------------------------------------

  function planBox() {
    return document.getElementById("plan") || app;
  }

  /** Plans `body`, shows the plan, applies it on confirm; `refresh(notice)` re-renders the view after an apply. */
  function planAndConfirm(body, refresh) {
    setStatus("Planning...");
    api("POST", "/api/plan", body).then(function (doc) {
      setStatus("");
      var plan = doc.plan;
      mount(document, planBox(), [
        h("h3", {}, "Plan: " + plan.action + (plan.blocked ? " (blocked)" : "")),
        h("ol", {}, plan.steps.map(function (s) { return h("li", {}, stepText(s)); })),
        plan.diagnostics.length ? h("ul", { class: "diags" }, plan.diagnostics.map(function (d) { return h("li", { class: d.severity }, diagText(d)); })) : null,
        h("button", { type: "button", class: "danger", disabled: plan.blocked, onClick: function () { apply(plan, refresh); } }, "Apply this plan"),
        h("button", { type: "button", onClick: function () { mount(document, planBox(), []); } }, "Discard"),
      ]);
    }, fail);
  }

  function apply(plan, refresh) {
    setStatus("Applying...");
    call("POST", "/api/apply", { planId: plan.id, fingerprint: plan.fingerprint }).then(function (r) {
      var doc = r.doc;
      if (doc && doc.ok) {
        var result = doc.data.result;
        var notice = result
          ? h("p", {}, "Applied. The backup run id is " + result.runId + ".")
          : h("p", {}, "Nothing to do; nothing was written.");
        setStatus(result ? "Done: " + result.done + " step(s). Run " + result.runId + "." : "Nothing to do.");
        // Show the state after the change (visibility, override, copies), keeping the notice visible.
        if (refresh) refresh(notice);
        else mount(document, planBox(), notice);
      } else {
        fail(new Error(doc && doc.error ? doc.error.code + ": " + doc.error.message : "HTTP " + r.status));
      }
    }, fail);
  }

  // ---- other views -----------------------------------------------------------------------------------------------

  function viewDoctor() {
    show(h("p", {}, "Loading..."));
    api("GET", q("/api/doctor", { repo: state.repo })).then(function (doc) {
      show([
        h("h2", {}, "Doctor"),
        h("p", {}, doc.counts.error + " error(s), " + doc.counts.warning + " warning(s), " + doc.counts.info + " info"),
        h("ul", { class: "diags" }, doc.findings.map(function (d) { return h("li", { class: d.severity }, diagText(d)); })),
      ]);
    }, fail);
  }

  function viewCost(context) {
    show(h("p", {}, "Loading..."));
    api("GET", q("/api/cost", { repo: state.repo, context: context })).then(function (doc) {
      show([
        h("h2", {}, "Listing cost"),
        h("form", { class: "inline", onSubmit: function (ev) { ev.preventDefault(); viewCost(ev.target.elements.context.value); } }, [
          h("label", {}, ["Context tokens ", h("input", { name: "context", type: "number", min: "1", value: String(doc.contextTokens) })]),
          h("button", { type: "submit" }, "Update"),
        ]),
        h("p", { class: doc.overBudget ? "error" : "" }, "Used " + doc.usedChars + " of " + doc.budgetChars + " chars" + (doc.budgetEstimated ? " (estimate)" : "") + ", about " + doc.usedTokens + " tokens."),
        table(["Name", "Scope", "Visibility", "Chars", "Tokens"], doc.lines.map(function (l) {
          return [l.name, l.scope, l.visibility, String(l.listingChars) + (l.capped ? " (capped)" : ""), String(l.tokens)];
        })),
      ]);
    }, fail);
  }

  function viewUsage(since) {
    show(h("p", {}, "Loading..."));
    api("GET", q("/api/usage", { since: since })).then(function (doc) {
      show([
        h("h2", {}, "Usage (experimental)"),
        h("form", { class: "inline", onSubmit: function (ev) { ev.preventDefault(); viewUsage(ev.target.elements.since.value); } }, [
          h("label", {}, ["Since ", h("input", { name: "since", value: since, placeholder: "30d or 2026-01-31" })]),
          h("button", { type: "submit" }, "Update"),
        ]),
        h("p", { class: "muted" }, doc.filesRead + " transcript file(s), " + doc.linesRead + " line(s) read, " + doc.linesSkipped + " skipped."),
        table(["Skill", "Uses", "Sessions", "Last used"], doc.rows.map(function (r) { return [r.name, String(r.count), String(r.sessions), r.lastUsed]; })),
        h("h3", {}, "Not used"),
        h("p", {}, doc.unused.length ? doc.unused.join(", ") : "none"),
      ]);
    }, fail);
  }

  function viewRuns(notice) {
    if (!notice) show(h("p", {}, "Loading..."));
    return api("GET", "/api/runs").then(function (doc) {
      show([
        h("h2", {}, "Backups"),
        table(["Run", "Action", "State", "Started", "Size", ""], doc.runs.map(function (r) {
          return [r.runId, r.action, r.state, r.startedAt, String(r.bytes), h("button", { type: "button", onClick: function () { planAndConfirm({ action: "restore", runId: r.runId }, viewRuns); } }, "Restore")];
        })),
        h("div", { id: "plan" }),
      ]);
      if (notice) mount(document, planBox(), notice);
    }, fail);
  }

  // ---- start -----------------------------------------------------------------------------------------------------

  function start() {
    var code = window.location.hash.slice(1);
    window.history.replaceState(null, "", "/");
    stopBtn.addEventListener("click", function () {
      call("POST", "/api/shutdown", {}).then(function () {
        state.stopped = true;
        state.token = null;
        setStatus("The UI has stopped. You can close this tab.");
        show([]);
      }, fail);
    });
    repoSel.addEventListener("change", function () {
      state.repo = repoSel.value || null;
      route();
    });
    if (!/^[0-9a-f]+$/.test(code)) {
      setStatus("Open the URL that `rulecast ui` printed (it carries a one-time code). Reloading this page needs a new `rulecast ui`.", true);
      return;
    }
    fetch("/api/session", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code: code }), cache: "no-store", credentials: "omit" })
      .then(function (r) { return r.json(); })
      .then(function (doc) {
        if (!doc.ok) return Promise.reject(new Error(doc.error.code + ": " + doc.error.message));
        state.token = doc.data.token;
        return api("GET", "/api/repos");
      })
      .then(function (data) {
        state.repos = data.repos;
        state.repo = data.current;
        renderRepos();
        renderTabs();
        route();
      }, fail);
  }

  start();
})(typeof globalThis !== "undefined" ? globalThis : this);
