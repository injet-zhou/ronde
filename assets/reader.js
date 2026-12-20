(() => {
  "use strict";
  const all = (selector, root = document) => Array.from(root.querySelectorAll(selector));
  const workspace = document.querySelector("#queue");
  const message = document.querySelector("#notice");
  const dialogs = all("dialog");
  let timeout;
  function notify(text) {
    (dialogs.find((d) => d.open) || document.body).append(message);
    message.textContent = text;
    message.hidden = false;
    clearTimeout(timeout);
    timeout = setTimeout(() => {
      message.hidden = true;
    }, 2800);
  }
  const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";
  function openDialog(dialog) {
    message.hidden = true;
    dialog.showModal();
  }
  const terminal = document.querySelector("#terminal-tools");
  for (const trigger of all('[aria-controls="terminal-tools"]'))
    trigger.addEventListener("click", () => openDialog(terminal));
  const full = terminal.querySelector("#full-commands");
  const commands = new Map(all("button[data-copy]").map((button) => [button, button.dataset.copy]));
  // Some browsers suppress selections inside buttons. A read-only field
  // gives keyboard users an actual selectable command if clipboard access
  // is unavailable on a local file.
  const manual = document.createElement("textarea");
  manual.className = "manual-command";
  manual.readOnly = true;
  manual.rows = 3;
  manual.setAttribute("aria-label", "手动复制命令");
  manual.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    manual.previousElementSibling?.focus();
    manual.remove();
  });
  const badMinutes = (value) =>
    value !== "" &&
    (!/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(value) ||
      !Number.isSafeInteger(Math.round(Number(value) * 100)));
  function renderCommand(button, command) {
    if (button.nextElementSibling === manual) manual.remove();
    const prefix = full.checked ? terminal.dataset.launch : terminal.dataset.short;
    const decision = /^ronde (?:answer|choose|revise|approve|reject|retry|depend) /.test(command);
    const amount = decision
      ? button.closest("article, .standalone")?.querySelector(".effort input")?.value.trim()
      : "";
    const invalid = amount && badMinutes(amount);
    const flag = amount && !invalid ? " --add-minutes " + amount : "";
    const value = command && !invalid ? prefix + flag + command.slice("ronde".length) : "";
    button.disabled = !value || button.hasAttribute("data-unavailable");
    if (button.dataset.copy === value) return;
    button.dataset.copy = value;
    if (command) button.querySelector("code").textContent = value || "请先修正本次用时";
  }
  const updateCommands = () => {
    for (const [button, command] of commands) renderCommand(button, command);
  };
  full.addEventListener("change", updateCommands);
  updateCommands();
  for (const field of all(".effort input")) {
    const owner = field.closest("article, .standalone");
    const update = () => {
      const bad = badMinutes(field.value.trim());
      field.setAttribute("aria-invalid", String(bad));
      field.closest(".effort").querySelector("[role=alert]").hidden = !bad;
      for (const button of all("button[data-copy]", owner))
        renderCommand(button, commands.get(button));
    };
    field.addEventListener("input", update);
    if (field.value) update();
  }
  function previewCommand(button, command, placeholder) {
    commands.set(button, command);
    renderCommand(button, command);
    if (command) button.removeAttribute("aria-description");
    else button.setAttribute("aria-description", "填写内容后复制命令");
    if (!command) button.querySelector("code").textContent = placeholder;
  }
  for (const modal of dialogs) {
    modal.querySelector(".close").addEventListener("click", () => modal.close());
    modal.addEventListener("close", () => {
      manual.remove();
      message.hidden = true;
      document.body.append(message);
    });
  }
  const preview = document.querySelector("#large-sample");
  for (const button of all(".sample")) {
    const image = button.querySelector("img");
    const broken = () => {
      button.disabled = true;
      const parent = button.closest(".comparison");
      const message = document.createElement("p");
      message.className = "failed";
      message.setAttribute("role", "alert");
      message.textContent = "样例无法显示，请核对原始记录。";
      button.replaceWith(message);
      for (const choice of all("figcaption .copy", parent)) {
        choice.dataset.unavailable = "true";
        choice.disabled = true;
      }
    };
    if (image.complete && !image.naturalWidth) broken();
    else image.addEventListener("error", broken, { once: true });
    button.addEventListener("click", () => {
      preview.querySelector("h2").textContent = image.alt;
      preview.querySelector(".large-image").replaceChildren(image.cloneNode(false));
      openDialog(preview);
    });
  }
  const dialog = document.getElementById("edit-trial");
  if (dialog) {
    const fields = all("[name]", dialog);
    let original;
    const update = () => {
      const args = [];
      let invalid = false;
      for (const field of fields) {
        const { name } = field;
        const value = name === "note" ? field.value : field.value.trim();
        const amount = name === "minutes" || name === "baseline";
        const bad = amount && badMinutes(value);
        field.setAttribute("aria-invalid", String(bad));
        if (bad) invalid = true;
        if (value === original[name]) continue;
        if (name === "note") args.push("--note=" + quote(value));
        else args.push("--" + name, amount && !value ? "unknown" : value);
      }
      dialog.querySelector(".edit-error").hidden = !invalid;
      const prefix = "ronde record " + original.number + " --revision " + original.revision;
      previewCommand(
        dialog.querySelector(".copy"),
        invalid || args.length === 0 ? "" : [prefix, ...args].join(" "),
        prefix + " …",
      );
    };
    for (const field of fields) field.addEventListener("input", update);
    for (const edit of all(".edit-trial")) {
      edit.addEventListener("click", () => {
        original = edit.dataset;
        dialog.querySelector("h2").textContent = "记录 #" + original.number;
        for (const field of fields) field.value = original[field.name];
        update();
        openDialog(dialog);
        fields[0].focus();
      });
    }
  }
  for (const form of all(".answer")) {
    const inputs = all("textarea", form);
    const button = form.querySelector("button");
    const update = () => {
      const answers = inputs.map((input) => input.value.trim());
      const prefix = form.dataset.prefix;
      const command = answers.every(Boolean)
        ? prefix + (prefix.endsWith("=") ? "" : " ") + answers.map(quote).join(" ")
        : "";
      previewCommand(button, command, form.dataset.prefix + " …");
    };
    for (const input of inputs) input.addEventListener("input", update);
    update();
  }
  for (const copy of all("button[data-copy]")) {
    copy.addEventListener("click", async () => {
      manual.remove();
      try {
        await navigator.clipboard.writeText(copy.dataset.copy);
        notify(full.checked ? "命令已复制，可在本机终端中运行" : "命令已复制，请在仓库中运行");
      } catch {
        manual.value = copy.dataset.copy;
        copy.after(manual);
        manual.focus();
        manual.select();
        notify("已选中命令，请按 Ctrl+C 或 ⌘C 复制");
      }
    });
  }
  if (!workspace) return;
  const trial = document.getElementById("trial");
  const trialFilter = document.querySelector("#trial-filter");
  if (trialFilter) {
    const input = trial.querySelector("input[type=search]");
    const matches = all("tbody tr", trial).map((row) => {
      const { minutes, baseline, regression, note } = row.querySelector(".edit-trial").dataset;
      const text = (row.querySelector(".trial-name").textContent + " " + note).toLocaleLowerCase();
      return {
        row,
        text,
        filters: {
          all: true,
          human: minutes === "",
          baseline: baseline === "",
          increase: row.dataset.increase === "yes",
          unknown: regression === "unknown",
          yes: regression === "yes",
          warning: row.dataset.warning === "yes",
        },
      };
    });
    const apply = () => {
      const phrase = input.value.trim().toLocaleLowerCase();
      let count = 0;
      for (const entry of matches) {
        const show = entry.filters[trialFilter.value] && entry.text.includes(phrase);
        entry.row.hidden = !show;
        if (show) count++;
      }
      trial.querySelector(".table").hidden = count === 0;
      trial.querySelector("#trial-empty").hidden = count !== 0;
      trial.querySelector("#trial-count").textContent = count + " / " + matches.length + " 项";
    };
    input.addEventListener("input", apply);
    trialFilter.addEventListener("change", apply);
    apply();
  }
  const sidebar = workspace.querySelector("aside");
  const rows = all(".row", sidebar);
  const reader = workspace.querySelector(".reader");
  const panels = new Map(
    all("article[data-issue]", reader).map((article) => [
      "#issue-" + article.dataset.issue,
      article,
    ]),
  );
  const byHash = new Map(rows.map((row) => [row.getAttribute("href"), row]));
  const tabs = all("header nav a");
  const search = sidebar.querySelector(".search input");
  const empty = sidebar.querySelector("#no-matches");
  const groups = all(".group", sidebar).map((section) => ({
    section,
    counter: section.querySelector("h2 span"),
    items: all(".row", section).map((row) => ({
      row,
      text: (row.textContent + " " + row.dataset.pull).toLocaleLowerCase(),
    })),
  }));
  const narrow = matchMedia("(max-width: 760px)");
  // The snapshot starts with its first row and article selected. Visiting
  // another task only changes those two pairs, even for a deep link.
  let current = rows[0];
  const strip = sidebar.querySelector(".tasks");
  function revealCard() {
    if (!narrow.matches || workspace.hidden || !current || current.hidden) return;
    // Scroll the horizontal list alone. Moving the page would cover the
    // selected article or the search field when navigating with a keyboard.
    const card = current.getBoundingClientRect();
    const bounds = strip.getBoundingClientRect();
    if (card.left < bounds.left || card.right > bounds.right) {
      strip.scrollLeft += card.left - bounds.left + (card.width - bounds.width) / 2;
    }
  }
  narrow.addEventListener("change", revealCard);
  function route(focus) {
    manual.remove();
    message.hidden = true;
    dialogs.find((d) => d.open)?.close();
    const isTrial = location.hash === "#trial";
    const next = byHash.get(location.hash) || current;
    workspace.hidden = isTrial;
    trial.hidden = !isTrial;
    for (const link of tabs) {
      const active = isTrial ? link.hash === "#trial" : link.hash === "#queue";
      link.setAttribute("aria-current", active ? "page" : "false");
    }
    if (next !== current) {
      current.setAttribute("aria-current", "false");
      const article = panels.get(next.hash);
      panels.get(current.hash).replaceWith(article);
      next.setAttribute("aria-current", "page");
      article.hidden = false;
      current = next;
    }
    if (!isTrial && current?.hidden) {
      search.value = "";
      filter();
    }
    if (focus) {
      const target = isTrial ? trial : current ? panels.get(current.hash) : reader;
      target.querySelector("h1")?.focus({ preventScroll: true });
      if (!isTrial && narrow.matches && location.hash !== "#queue")
        reader.scrollIntoView({ block: "start" });
      else window.scrollTo({ top: 0 });
    }
    if (narrow.matches) revealCard();
    else if (!isTrial && current) current.scrollIntoView({ block: "nearest" });
  }
  function filter() {
    const query = search.value.trim().toLocaleLowerCase();
    let total = 0;
    for (const { section, items, counter } of groups) {
      let count = 0;
      for (const { row, text } of items) {
        const show = text.includes(query);
        if (show === row.hidden) row.hidden = !show;
        if (show) count++;
      }
      counter.textContent = String(count);
      section.hidden = count === 0;
      total += count;
    }
    empty.hidden = total > 0 || !query;
    if (!query) revealCard();
  }
  search.addEventListener("input", filter);
  search.addEventListener("keydown", (event) => {
    if (event.key === "Enter") rows.find((r) => !r.hidden)?.click();
    if (event.key === "Escape") {
      search.value = "";
      filter();
    }
  });
  for (const link of all("a[href^='#']"))
    link.addEventListener("click", (e) => {
      if (link.hash === location.hash) {
        e.preventDefault();
        route(true);
      }
    });
  addEventListener("hashchange", () => route(true));
  // Leave only the selected article in the layout tree. Keep the
  // original elements and listeners, including unsaved answers, minutes
  // and open evidence sections, when switching away and back.
  for (const panel of panels.values()) if (panel.hidden) panel.remove();
  route(false);
})();
