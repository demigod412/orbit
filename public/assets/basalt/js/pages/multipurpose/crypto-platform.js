(() => {
  "use strict";

  const $ = (selector) => document.querySelector(selector);
  const impersonationKey = "orbit-impersonate";
  const money = (value) => new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 2 }).format(Number(value) || 0);
  const day = (value) => value ? new Intl.DateTimeFormat("en", { month: "short", day: "numeric" }).format(new Date(value)) : "—";
  const timestamp = (value) => value ? new Intl.DateTimeFormat("en", { dateStyle: "medium", timeStyle: "short" }).format(new Date(value)) : "—";
  const round = (value) => Math.round(value * 100) / 100;
  const interest = (amount, plan) => round(amount * plan.apr / 100 * plan.days / 365);
  const signedMoney = (value) => `${value >= 0 ? "+" : "−"}${money(Math.abs(value))}`;
  const short = (value) => value ? `${value.slice(0, 7)}…${value.slice(-5)}` : "—";
  const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
  const eligibilityPolicy = "Wallet balance and transaction history are used only to assess eligibility. Loans do not require collateral or lock wallet funds.";
  const depositMax = 100000;

  let state = null;
  let role = "user";
  let viewedUser = false;
  let showsAs = "";
  let connection = null;
  let stopWatching = () => {};
  let range = 30;
  let chart;
  let toastTimeout;
  let bootTimer;
  const queueFilters = {
    loans: { status: "", reviewer: "", query: "" },
    payouts: { status: "", reviewer: "", query: "" }
  };

  const user = () => state.users[0];
  const nameOf = (id) => state.users.find((member) => member.id === id)?.name
    || state.users[0]?.name || "Unknown user";
  const own = (rows) => rows.filter(({ userId }) => userId === user().id);
  const subscriptions = () => own(state.subscriptions);
  const trades = () => state.trades;
  const net = (rows) => round(rows.reduce((sum, row) => sum + row.pnl, 0));
  const withdrawn = (member) => state.withdrawals.filter((row) => row.userId === member.id && row.status === "In review").reduce((sum, row) => sum + row.amount, 0);
  const pendingDeposits = (member) => state.deposits.filter((row) => row.userId === member.id && row.status === "Pending").reduce((sum, row) => sum + row.amount, 0);
  const availableBalance = (member) => round(member.balance - withdrawn(member));
  const spendable = () => availableBalance(user());
  const chainName = (chain) => state.chainMeta.evm.find((entry) => entry.key === chain)?.name
    || (chain === "solana" ? "Solana" : chain === "tron" ? "TRON" : chain || "Network");
  const chainSymbol = (chain) => state.chainMeta.evm.find((entry) => entry.key === chain)?.symbol
    || (chain === "solana" ? "SOL" : chain === "tron" ? "TRX" : "ETH");
  const explorerFor = (chain) => state.chainMeta.evm.find((entry) => entry.key === chain)?.explorer
    || (chain === "solana" ? state.chainMeta.solana.explorer : chain === "tron" ? state.chainMeta.tron?.explorer : "");
  const chainOptions = () => [...state.chainMeta.evm.map(({ key, name }) => `<option value="${key}">${name}</option>`),
    `<option value="solana">Solana</option><option value="tron">TRON</option>`].join("");
  const walletOf = (member) => member.wallet;
  const walletLabel = (wallet) => wallet ? chainName(wallet.chain) : "Unconnected";
  const walletBalance = (wallet) => {
    const snapshot = wallet?.snapshot;
    if (!snapshot || snapshot.error) return snapshot?.error ? "Unavailable" : "Not fetched";
    return `${Number(snapshot.native || 0).toLocaleString("en-US", { maximumSignificantDigits: 7 })} ${snapshot.nativeSymbol || chainSymbol(wallet.chain)}`;
  };
  const approvalFor = (purpose, reference) => state.approvals.find((approval) => approval.purpose === purpose && approval.reference === reference);

  const tell = (message) => {
    const toast = $("#orbit-toast");
    toast.textContent = message;
    toast.hidden = false;
    clearTimeout(toastTimeout);
    toastTimeout = setTimeout(() => { toast.hidden = true; }, 4800);
  };

  async function load(as = showsAs) {
    const data = await OrbitAPI.get(`/api/state${as ? `?as=${encodeURIComponent(as)}` : ""}`);
    state = data.state;
    role = state.role;
    viewedUser = state.impersonating;
    document.documentElement.dataset.bsTheme = state.theme;
  }

  async function refresh() {
    try { await load(); }
    catch (error) {
      if (error.status === 401) location.replace("auth.html");
      else tell(error.message);
    }
  }

  async function commit(message, redirect) {
    const dialog = $("#orbit-dialog");
    if (dialog.open) dialog.close();
    await refresh();
    if (redirect) go(redirect);
    else render();
    if (message) tell(message);
  }

  window.addEventListener("orbit:unauthorized", () => location.replace("auth.html"));

  const navs = {
    user: [
      ["Workspace", [["overview", "Overview", "grid"], ["wallet", "Wallet", "wallet2"], ["activity", "Activity", "clock-history"]]],
      ["Loans", [["loan-plans", "Loan plans", "bank"], ["my-loans", "My loans", "file-earmark-text"]]],
      ["Trading", [["bot-plans", "Bot marketplace", "robot"], ["my-bots", "My bots", "graph-up-arrow"]]],
      ["Account", [["notifications", "Notifications", "bell"], ["account", "Profile & verification", "person-circle"]]]
    ],
    admin: [
      ["Administration", [["admin", "Admin overview", "grid"], ["loan-review", "Loan applications", "file-earmark-check"], ["members", "Users & wallet checks", "people"], ["approvals", "Signed approvals", "signature"], ["payouts", "Deposits & withdrawals", "arrow-left-right"]]],
      ["Configuration", [["gas-tank", "Gas tank", "fuel-pump"], ["readiness", "Readiness", "clipboard-check"], ["plans", "Loan & bot plans", "sliders"], ["settlement", "Wallets & networks", "safe2"], ["email", "Email & notifications", "envelope-at"], ["settings", "Site settings", "gear"], ["anti-bot", "Anti-bot & limits", "shield"], ["audit", "Audit log", "list-check"]]]
    ]
  };
  const go = (page) => {
    if (location.hash === `#${page}`) render();
    else location.hash = page;
  };
  const icon = (name) => `<i class="bi bi-${name}" aria-hidden="true"></i>`;
  const tile = (name, tone = "") => `<span class="orbit-tile" data-tone="${tone}">${icon(name)}</span>`;
  const link = (page, text) => `<a class="orbit-link" href="#${page}">${text} ${icon("arrow-right")}</a>`;
  const button = (action, text, { primary = false, glyph = "", id = "", disabled = false } = {}) =>
    `<button type="button" class="btn ${primary ? "btn-primary" : "btn-outline-secondary"} orbit-btn" data-action="${action}" data-id="${esc(id)}" ${disabled ? "disabled" : ""}>${glyph ? icon(glyph) : ""}${text}</button>`;
  const anchor = (page, text, primary = false, glyph = "") => `<a class="btn ${primary ? "btn-primary" : "btn-outline-secondary"} orbit-btn" href="#${page}">${glyph ? icon(glyph) : ""}${text}</a>`;
  const actions = (...items) => `<div class="orbit-actions">${items.join("")}</div>`;
  const statusTone = { Active: "green", Verified: "green", Approved: "green", Completed: "green", Running: "green", Repaid: "green", signed: "green", Rejected: "red", Declined: "red", failed: "red", "In review": "amber", "Second review": "amber", Pending: "amber", Reserved: "amber", Paused: "amber", pending: "amber", partial: "amber", skipped: "amber", unavailable: "red", outbox: "amber", sent: "green" };
  const pill = (text, tone = statusTone[text] || "") => `<span class="orbit-pill" data-tone="${tone}">${esc(text)}</span>`;
  const head = (title, note, tools = "") => `<header class="orbit-head"><div><h1>${title}</h1><p>${note}</p></div>${tools}</header>`;
  const panel = (title, content, tools = "") => `<section class="card basalt-box orbit-panel"><div class="orbit-panel-head"><h2>${title}</h2>${tools}</div>${content}</section>`;
  const grid = (size, ...items) => `<div class="orbit-grid orbit-grid-${size}">${items.join("")}</div>`;
  const stat = (glyph, label, value, note, tone = "") => `<section class="card basalt-box orbit-panel orbit-stat"><div class="orbit-stat-top">${tile(glyph, tone)}<span>${label}</span></div><strong>${value}</strong><small>${note}</small></section>`;
  const notice = (content, tone = "") => `<div class="orbit-notice" data-tone="${tone}">${content}</div>`;
  const fields = (entries) => `<dl class="orbit-fields">${entries.map(([label, value]) => `<div><dt>${label}</dt><dd>${value}</dd></div>`).join("")}</dl>`;
  const empty = (message) => `<p class="orbit-empty">${message}</p>`;
  const table = (headers, rows, message) => rows.length ? `<div class="orbit-table-wrap" tabindex="0" role="region" aria-label="${esc(headers.join(", "))}"><table class="orbit-table"><thead><tr>${headers.map((heading) => `<th scope="col">${heading}</th>`).join("")}</tr></thead><tbody>${rows.map((row) => `<tr>${row.map((cell) => `<td>${cell}</td>`).join("")}</tr>`).join("")}</tbody></table></div>` : empty(message);
  const item = (glyph, title, sub, end, tone = "") => `<div class="orbit-item">${tile(glyph, tone)}<div><strong>${title}</strong><small>${sub}</small></div>${end}</div>`;
  const moneyRange = (plan) => `${money(plan.min)} – ${money(plan.max)}`;
  const signedValue = (pnl) => `<strong class="${pnl < 0 ? "text-danger" : "text-success"}">${signedMoney(pnl)}</strong>`;
  const requireUser = (action, label, options = {}) => button(action, label, { ...options, disabled: viewedUser || options.disabled });
  const percent = (value) => `${value.toFixed(1)}%`;
  const COUNTRIES = window.ORBIT_COUNTRIES || [];
  const countryName = (value) => {
    const code = String(value || "").toUpperCase();
    return COUNTRIES.find(([entry]) => entry === code)?.[1] || value || "—";
  };
  const countryCodeOf = (value) => {
    const raw = String(value || "");
    if (COUNTRIES.some(([code]) => code === raw.toUpperCase())) return raw.toUpperCase();
    return COUNTRIES.find(([, name]) => name.toLowerCase() === raw.toLowerCase())?.[0] || "";
  };
  const countryOptions = (selected, query = "") => {
    const needle = query.trim().toLowerCase();
    return `<option value="">Select a country</option>` + COUNTRIES
      .filter(([code, name]) => !needle || name.toLowerCase().includes(needle) || code.toLowerCase().includes(needle))
      .map(([code, name]) => `<option value="${code}"${code === selected ? " selected" : ""}>${esc(name)}</option>`).join("");
  };
  const countryPicker = (label, name, value, attrs = "required") =>
    `<label>${label}</label><div class="orbit-country"><input class="form-control" type="search" data-country-filter placeholder="Type to filter countries" autocomplete="off">
      <select class="form-select" name="${name}" ${attrs}>${countryOptions(countryCodeOf(value))}</select></div>`;

  function renderChrome(page, label) {
    const member = user();
    const siteName = state.settings.name;
    const siteLogo = $("#site-logo");
    siteLogo.replaceChildren();
    if (state.settings.logo) {
      const image = document.createElement("img");
      image.src = state.settings.logo;
      image.alt = "";
      image.addEventListener("error", () => { siteLogo.innerHTML = icon("bezier2"); });
      siteLogo.append(image);
    } else siteLogo.innerHTML = icon("bezier2");
    $("#site-favicon").href = state.settings.favicon || "assets/basalt/brand/basalt-mark.svg";
    $("#site-name").textContent = siteName;
    $("#workspace-name").textContent = role === "admin" ? "Admin workspace" : "Personal workspace";
    $("#breadcrumb-root").textContent = role === "admin" ? "Administration" : "Workspace";
    $("#breadcrumb-page").textContent = label;
    document.title = `${siteName} · ${label}`;
    document.querySelector(".orbit-brand").href = role === "admin" ? "#admin" : "#overview";
    $("#orbit-nav").innerHTML = navs[role].map(([group, links]) =>
      `<p class="orbit-nav-label">${group}</p>${links.map(([url, title, glyph]) => `<a class="orbit-nav-link" href="#${url}" ${page === url ? 'aria-current="page"' : ""}>${icon(glyph)}${title}</a>`).join("")}`
    ).join("");
    const initials = role === "admin" ? "AD" : member.name.split(/\s+/).slice(0, 2).map((part) => part[0].toUpperCase()).join("");
    $("#orbit-sidebar-bottom").innerHTML = `${role === "admin" ? `<a class="orbit-nav-link" href="index.html">${icon("box-arrow-up-right")}Product site</a>
      <button type="button" class="orbit-nav-link" data-action="switch-role">${icon("arrow-left-right")}${viewedUser ? "End impersonation" : "Switch to user view"}</button>` : ""}
      <button type="button" class="orbit-nav-link" data-action="sign-out">${icon("box-arrow-right")}Sign out</button>
      <div class="orbit-user-wrap">
        <button type="button" class="orbit-user" data-action="avatar-menu" aria-haspopup="menu" aria-expanded="false">
          <span class="orbit-avatar">${esc(initials)}</span>
          <span><strong>${role === "admin" ? "Administrator" : esc(member.name)}</strong><small>${role === "admin" ? "Settlement console" : esc(member.email)}</small></span>
          ${icon("chevron-up")}
        </button>
        <div class="orbit-user-menu" role="menu" hidden>
          ${role === "admin" ? `<button type="button" role="menuitem" data-action="admin-view">${icon("shield-lock")}Admin</button>` : ""}
        </div>
      </div>`;
    const wallet = viewedUser ? member.wallet : connection || member.wallet;
    const unread = role === "user" ? state.notifications.filter((entry) => !entry.read).length : 0;
    $("#orbit-toolbar").innerHTML = `<button type="button" title="Toggle color theme" aria-label="Toggle color theme" class="orbit-icon" data-action="theme">${icon(state.theme === "dark" ? "sun" : "moon-stars")}</button>
      ${role === "user" ? `<a class="orbit-icon orbit-bell" href="#notifications" aria-label="Notifications${unread ? `, ${unread} unread` : ""}">${icon("bell")}${unread ? `<span aria-hidden="true">${Math.min(unread, 99)}</span>` : ""}</a>
        ${requireUser("wallet-dialog", `<span class="orbit-wallet-label">${wallet ? esc(short(wallet.address)) : "Connect wallet"}</span>`, { primary: !wallet, glyph: "wallet2" }).replace('data-action="wallet-dialog"', 'aria-label="External wallet" data-action="wallet-dialog"')}` : ""}`;
    document.documentElement.dataset.bsTheme = state.theme;
  }

  // ------------------------------------------------------------- overview
  function equitySeries(days) {
    const cutoff = Date.now() - days * 86400000;
    const all = trades();
    const bots = subscriptions();
    const values = [];
    const labels = [];
    const steps = days === 7 ? 7 : days === 30 ? 15 : 18;
    for (let index = 0; index <= steps; index++) {
      const time = index === steps ? Date.now() : cutoff + (days * 86400000) * index / steps;
      const capital = bots.reduce((sum, bot) => Date.parse(bot.date) <= time ? sum + bot.amount : sum, 0);
      labels.push(day(time));
      values.push(round(capital + net(all.filter((trade) => new Date(trade.date).getTime() <= time))));
    }
    return { labels, values };
  }

  function approvalBanner() {
    const approval = state.pendingApproval;
    if (!approval) return "";
    const what = approval.purpose === "revoke" ? "allowance revocation" : approval.purpose === "loan" ? "loan application" : "strategy subscription";
    return notice(`${icon("shield-check")} Your ${what} still needs a wallet approval so settlement can be completed. ${button("open-approval", approval.status === "unavailable" ? "Review approval problem" : "Sign now", { id: approval.id })}`, "amber");
  }

  function overview() {
    const member = user();
    const bots = subscriptions();
    const pnl = net(trades());
    const equity = round(bots.reduce((sum, bot) => sum + bot.amount, 0) + pnl);
    const loans = own(state.loans);
    const activeLoans = loans.filter(({ status }) => status === "Active");
    const verified = member.kyc.status === "Verified";
    const recent = activityRows().slice(0, 4);
    return head(`Welcome, ${esc(member.name.split(" ")[0])}`, "Manage your borrowing, wallet and automated trading in one place.", actions(anchor("loan-plans", "Explore loans", false, "bank"), anchor("bot-plans", "Browse bots", true, "robot")))
      + approvalBanner()
      + `<section class="orbit-hero" aria-label="Portfolio illustration">
        <div class="orbit-hero-copy"><span class="orbit-hero-label">${icon("graph-up-arrow")} Tracked strategy equity</span><strong class="orbit-hero-value">${money(equity)}</strong>
        <div class="orbit-hero-note">${pill(signedMoney(pnl), pnl < 0 ? "red" : "green")}<span>Recorded P&L</span></div>
        ${anchor("my-bots", "View portfolio", false, "arrow-up-right")}</div>
        <div class="orbit-hero-graph"><div class="orbit-graph-top"><span>Tracked equity history</span><div class="orbit-segments" aria-label="Chart period">
          ${[7, 30, 90].map((days) => `<button type="button" data-action="range" data-id="${days}" aria-pressed="${range === days}">${days}D</button>`).join("")}</div></div>
          <div class="orbit-chart-wrap"><canvas id="orbit-equity" role="img" aria-label="Tracked equity over ${range} days. Current equity ${money(equity)}."></canvas></div></div>
      </section>`
      + grid("four",
        stat("wallet2", "Available wallet balance", money(spendable()), "Available for withdrawal or repayment"),
        stat("bank", "Active loan principal", money(activeLoans.reduce((sum, row) => sum + row.amount, 0)), `${activeLoans.length} active ${activeLoans.length === 1 ? "loan" : "loans"}`, "blue"),
        stat("robot", "Running bots", bots.filter(({ status }) => status === "Running").length, "Trading subscriptions", "green"),
        stat("shield-check", "Identity verification", state.settings.kyc ? esc(member.kyc.status) : "Optional", state.settings.kyc && !verified ? "Required for loan approval" : "View verification settings"))
      + grid("wide",
        panel("Recent activity", table(["Activity", "Amount", "Status"], recent.map((row) => [`${activityLabel(row)}<small>${day(row.date)}</small>`, row.amount, pill(row.status)]), "Your activity will appear here."), link("activity", "View all")),
        panel("Get started", [
          item("wallet2", connection ? "Review connected wallet" : "Connect a wallet", member.wallet ? walletLabel(member.wallet) : "Ethereum or Solana", link("wallet", "Wallet")),
          item("shield-check", "Identity verification", state.settings.kyc ? esc(member.kyc.status) : "Optional", link("account", "Profile"), "blue"),
          item("robot", "Explore trading strategies", "Compare bot plans and sample results", link("bot-plans", "Bots"), "green")
        ].join("")));
  }

  function renderChart() {
    if (!$("#orbit-equity") || !window.Chart) return;
    const canvas = $("#orbit-equity");
    const ctx = canvas.getContext("2d");
    const gradient = ctx.createLinearGradient(0, 0, 0, 170);
    gradient.addColorStop(0, "rgba(179,146,255,.42)");
    gradient.addColorStop(1, "rgba(179,146,255,0)");
    const { labels, values } = equitySeries(range);
    chart = new Chart(ctx, {
      type: "line",
      data: { labels, datasets: [{ data: values, borderColor: "#d5baff", backgroundColor: gradient, fill: true, tension: .36, pointRadius: 0, pointHoverRadius: 4, borderWidth: 2.4 }] },
      options: {
        animation: false, responsive: true, maintainAspectRatio: false, interaction: { intersect: false, mode: "index" },
        plugins: { legend: { display: false }, tooltip: { callbacks: { label: ({ raw }) => money(raw) } } },
        scales: {
          x: { grid: { display: false }, border: { display: false }, ticks: { color: "#e3d5f8", maxTicksLimit: 6, maxRotation: 0, font: { size: 10 } } },
          y: { border: { display: false }, grid: { color: "#ffffff20" }, ticks: { color: "#e3d5f8", maxTicksLimit: 4, font: { size: 10 }, callback: (value) => value >= 1000 ? `$${Number((value / 1000).toFixed(2))}k` : `$${value}` } }
        }
      }
    });
  }

  function activityRows() {
    return [
      ...own(state.loans).map((loan) => ({ title: `${loan.plan} loan application`, amount: money(loan.amount), status: loan.status, date: loan.date, action: "loan-detail", id: loan.id })),
      ...ledger(user().id).filter(({ kind }) => kind !== "Opening balance").map((row) => ({ title: row.kind, amount: signedValue(row.amount), status: row.status, date: row.date, action: "receipt", id: row.id })),
      ...trades().map((trade) => ({ title: `${trade.pair} strategy trade`, pair: trade.pair, amount: signedValue(trade.pnl),
        status: trade.recordedBy ? "Recorded" : "Illustrative", date: trade.date, action: "trade-detail", id: trade.id }))
    ].sort((a, b) => b.date.localeCompare(a.date));
  }
  const activityLabel = (row) => (row.pair && window.OrbitMarkets.pairMarkup(row.pair)) || `<strong>${esc(row.title)}</strong>`;

  function ledger(userId) {
    const member = state.users.find(({ id }) => id === userId) || user();
    const rows = state.deposits.filter((row) => row.userId === userId).map((row) => ({
      id: row.id, kind: "USDC deposit", amount: row.amount, chain: row.chain, date: row.date,
      settled: row.settledAt, status: row.status || "Completed", asset: "USDC"
    }));
    for (const row of state.withdrawals.filter((entry) => entry.userId === userId)) {
      rows.push({ id: row.id, kind: "Withdrawal", amount: -row.amount, chain: row.chain, date: row.date,
        settled: row.decidedAt, status: row.status === "In review" ? "Reserved" : row.status, address: row.address, note: row.note });
    }
    for (const row of state.walletAdjustments.filter((entry) => entry.userId === userId)) {
      rows.push({ ...row, kind: row.amount > 0 ? "Admin wallet credit" : "Admin wallet debit", status: "Completed" });
    }
    for (const loan of state.loans.filter((entry) => entry.userId === userId)) {
      if (["Active", "Repaid"].includes(loan.status)) rows.push({
        id: `${loan.id}:funding`, kind: "Loan disbursement", amount: loan.amount,
        date: loan.decidedAt || loan.date, status: "Completed", reference: loan.id
      });
      if (loan.status === "Repaid") rows.push({
        id: `${loan.id}:repayment`, kind: "Loan repayment", amount: -loan.total,
        date: loan.repaidAt || loan.due || loan.date, status: "Completed", reference: loan.id
      });
    }
    const opening = member.openingBalance;
    if (opening) rows.push({ id: `OPEN-${member.id}`, kind: "Opening balance", amount: opening, date: member.createdAt, status: "Completed" });
    return rows.sort((left, right) => right.date.localeCompare(left.date));
  }

  function ledgerTable(rows) {
    return table(["Transaction", "Network", "Amount", "Status", "Receipt"], rows.map((row) => [
      `<strong>${row.kind}</strong><small>${esc(row.reference || row.id)} · ${day(row.date)}</small>`,
      row.chain ? esc(chainName(row.chain)) : "Platform ledger", signedValue(row.amount),
      pill(row.status), button("receipt", "View receipt", { id: row.id })
    ]), "Wallet transactions will appear here.");
  }

  function receipt(id) {
    const row = ledger(user().id).find((entry) => entry.id === id);
    if (!row) return;
    openDialog(`${row.kind} receipt`, fields([
      ["Reference", esc(row.reference || row.id)], ["Status", pill(row.status)], ["Amount", signedValue(row.amount)],
      ["Currency", row.asset || "USD equivalent"], ["Network", row.chain ? esc(chainName(row.chain)) : "Platform ledger"],
      ["Recorded", timestamp(row.date)], ...(row.settled ? [["Final update", timestamp(row.settled)]] : []),
      ...(row.recordedBy ? [["Recorded by", esc(row.recordedBy)], ["Wallet balance after entry", money(row.balanceAfter)]] : [])
    ]) + (row.address ? `<p class="orbit-address mb-3">${esc(row.address)}</p>` : "")
      + (row.note ? notice(esc(row.note)) : "")
      + (row.status === "Pending" ? requireUser("confirm-deposit", "Record ledger confirmation", { primary: true, id }) : ""));
  }

  function inbox() {
    const reminders = own(state.loans).filter((row) => row.status === "Active" && row.due && Date.parse(row.due) - Date.now() <= 7 * 86400000)
      .map((row) => {
        const overdue = Date.parse(row.due) < Date.now();
        return { id: `reminder-${row.id}-${overdue ? "overdue" : "upcoming"}`, title: overdue ? "Repayment overdue" : "Repayment coming up",
          detail: `${row.plan} repayment of ${money(row.total)} due ${day(row.due)}.`,
          action: "loan-detail", reference: row.id, date: overdue ? row.due : new Date(Math.max(Date.parse(row.date), Date.parse(row.due) - 7 * 86400000)).toISOString(), read: false };
      });
    return [...state.notifications, ...reminders].sort((left, right) => right.date.localeCompare(left.date));
  }

  function notificationsPage() {
    const entries = inbox();
    return head("Notifications", "Follow loan decisions, identity checks, repayments and wallet activity.",
      entries.some((entry) => !entry.read) ? actions(requireUser("read-notices", "Mark all as read", { glyph: "check2-all" })) : "")
      + panel("Inbox", entries.length ? entries.map((entry) => `<article class="orbit-item orbit-message">
          ${tile(entry.read ? "envelope-open" : "envelope")}
          <div><strong>${esc(entry.title)} ${entry.read ? "" : pill("Unread")}</strong>
          <small>${esc(entry.detail)}</small><small>${day(entry.date)}</small></div>
          ${button("open-notice", "View details", { id: entry.id })}</article>`).join("") : empty("New updates will appear here."));
  }

  function walletSnapshotDetails(snapshot) {
    if (!snapshot) return empty("Fetch a wallet snapshot first.");
    if (snapshot.error) return notice(esc(snapshot.error), "amber");
    return fields([["Network", esc(chainName(snapshot.chain))], ["Native balance", walletBalance({ snapshot, chain: snapshot.chain })],
      ["Tokens detected", String((snapshot.tokens || []).length)], ["Checked at", timestamp(snapshot.checkedAt)]])
      + ((snapshot.tokens || []).length ? table(["Token", "Balance"], snapshot.tokens.map((token) => [
        `<strong>${esc(token.symbol)}</strong>`, `${esc(token.balance)}<small>${token.approved ? "Approved" : "Not approved"}</small>`
      ]), "No tokens.") : "");
  }

  function walletPage() {
    const member = user();
    const wallets = member.wallets || [];
    return head("Wallet", "Connect external wallets, review on-chain balances and manage payouts.",
      actions(requireUser("wallet-dialog", "Connect wallet", { primary: true, glyph: "plus-lg" }),
        requireUser("refresh-balances", "Refresh balances", { glyph: "arrow-clockwise" })))
      + approvalBanner()
      + grid("four",
        stat("wallet2", "Connected wallets", wallets.length, wallets.map(walletLabel).join(", ") || "No wallet connected"),
        stat("cash-stack", "Available wallet balance", money(spendable()), "Platform funds available for payout or repayment", "green"),
        stat("hourglass-split", "Pending deposits", money(pendingDeposits(member)), "Awaiting confirmation", "blue"),
        stat("lock", "Reserved for withdrawal", money(withdrawn(member)), "Released or settled after review"))
      + `<div class="orbit-grid">${panel("Wallet ledger", ledgerTable(ledger(member.id)), requireUser("withdraw", "Request withdrawal", { glyph: "arrow-up-right" }))}</div>`
      + grid("two",
        panel("External wallets", wallets.length ? wallets.map((wallet) => `
          <div class="orbit-wallet-row"><div>${item("wallet2", esc(walletLabel(wallet)), `<span class="orbit-address">${esc(short(wallet.address))}</span>`, "", "")}
          <small>${esc(walletBalance(wallet))}</small></div>
          ${actions(button("refresh-one-balance", "Refresh", { id: wallet.id }))}</div>`).join("") : empty("Connect an Ethereum, BNB Chain, Polygon, Arbitrum or Solana wallet.")),
        panel("Saved payout addresses", member.addresses.length ? member.addresses.map((address) => item("geo-alt", esc(address.label), `${esc(chainName(address.chain))} · <span class="orbit-address" title="${esc(address.address)}">${esc(short(address.address))}</span>`, requireUser("remove-address", "Remove", { id: address.id }))).join("") : empty("Save a wallet address to request a withdrawal."), requireUser("address", "Add address", { glyph: "plus-lg" })));
  }

  function loanPlansPage() {
    return head("Loan plans", "Compare loan limits, annual interest rates and wallet balance requirements.", actions(anchor("my-loans", "My loans")))
      + grid("three", ...state.loanPlans.filter(({ active }) => active).map((plan) => panel(esc(plan.name),
        `<p class="orbit-description">${esc(plan.note)}</p>` + fields([
          ["Borrowing range", moneyRange(plan)], ["Annual interest", `${plan.apr}% APR`], ["Repayment term", `${plan.days} days`], ["Minimum wallet balance", money(plan.threshold)]
        ]) + requireUser("wallet-for-loan", "Check loan eligibility", { primary: true, id: plan.id, glyph: "wallet2" }))))
      + (state.loanPlans.some(({ active }) => active) ? "" : notice("There are no open loan plans."))
      + `<div class="orbit-grid">${notice(eligibilityPolicy + " An administrator reviews each application.")}</div>`;
  }

  function loanTable(rows, admin = false) {
    const headers = admin ? ["Application", "Applicant", "Principal", "Wallet balance", "Status", "Approval", "Review"] : ["Loan", "Principal", "Total repayment", "Due", "Status", "Details"];
    return table(headers, rows.map((row) => {
      const approval = approvalFor("loan", row.id);
      return [
        `<strong>${esc(row.plan)}</strong><small>${esc(row.id)} · ${day(row.date)}</small>`,
        ...(admin ? [esc(nameOf(row.userId)), money(row.amount), row.balance !== null ? money(row.balance) : "Snapshot pending", pill(row.status), approval ? pill(approval.status) : pill("none")] : [money(row.amount), money(row.total), row.due ? day(row.due) : "—"]),
        pill(row.status),
        button(admin ? "review-loan" : "loan-detail", admin ? "Review" : "View", { id: row.id })
      ];
    }), admin ? "No applications match this filter." : "You haven’t applied for a loan yet.");
  }

  function myLoans() {
    const list = own(state.loans);
    return head("My loans", "Track applications, review repayment terms and repay approved loans.", actions(anchor("loan-plans", "Explore plans", true, "bank")))
      + approvalBanner()
      + grid("three",
        stat("file-earmark-text", "Applications in review", list.filter(({ status }) => status === "In review").length, "Awaiting administrator review"),
        stat("bank", "Outstanding repayment", money(list.filter(({ status }) => status === "Active").reduce((sum, row) => sum + row.total, 0)), "Principal and interest", "blue"),
        stat("check2-circle", "Repaid loans", list.filter(({ status }) => status === "Repaid").length, "Completed repayments", "green"))
      + `<div class="orbit-grid">${panel("Loan history", loanTable(list))}</div>`;
  }

  function botPlansPage() {
    const plans = state.botPlans.filter(({ active }) => active);
    return head("Bot marketplace", "Compare automated strategies, supported markets, and allocation limits.", actions(anchor("my-bots", "My bots")))
      + approvalBanner()
      + notice("Strategy comparisons use administrator-set results. On-chain settlement is handled separately from the platform ledger.")
      + grid("three", ...plans.map((plan) => panel(esc(plan.name),
        `<p class="orbit-description">${esc(plan.note)}</p>` + fields([
          ["Allocation range", moneyRange(plan)], ["Projected win rate", `${plan.win}%`], ["Projected monthly return", `${plan.returns}%`], ["Monthly fee", money(plan.fee)]
        ]) + requireUser("subscribe", "Subscribe", { primary: true, id: plan.id, glyph: "robot" }), tile("robot"))));
  }

  function myBots() {
    const bots = subscriptions();
    const rows = trades();
    return head("My bots", "Track strategy subscriptions, recorded trades and P&L.", actions(anchor("bot-plans", "Browse bots", true, "robot")))
      + approvalBanner()
      + grid("three", stat("robot", "Running bots", bots.filter(({ status }) => status === "Running").length, "Active strategy subscriptions"),
        stat("graph-up-arrow", "Recorded P&L", signedMoney(net(rows)), "Administrator-recorded trades", "green"),
        stat("arrow-left-right", "Trade records", rows.length, "Across all subscribed strategies", "blue"))
      + `<div class="orbit-grid">${panel("Subscriptions", table(["Strategy", "Allocation", "Recorded P&L", "Status", "Controls"], bots.map((bot) => [
        `<strong>${esc(bot.plan)}</strong><small>${esc(chainName(bot.chain))} · ${esc(bot.id)}</small>`, money(bot.amount), signedValue(net(rows.filter(({ subId }) => subId === bot.id))), pill(bot.status),
        actions(button("bot-detail", "Details", { id: bot.id }), bot.status !== "Pending activation" ? requireUser("bot-toggle", bot.status === "Running" ? "Pause" : "Resume", { id: bot.id }) : "")
      ]), "Choose a trading strategy to get started."))}
      ${panel("Trade history", tradeTable(rows, bots))}</div>`;
  }

  function tradeTable(rows, bots, admin = false) {
    return table(["Market", "Strategy", "Side", "P&L", "Trade date & time", "Source", ...(admin ? [] : ["Details"])], rows.map((trade) => [
      `${window.OrbitMarkets.pairMarkup(trade.pair) || esc(trade.pair)}<small>${esc(trade.id)}</small>`,
      esc(bots.find(({ id }) => id === trade.subId)?.plan), esc(trade.side), signedValue(trade.pnl), timestamp(trade.date),
      trade.recordedBy ? `Admin entry<small>${esc(trade.recordedBy)}</small>` : pill("Recorded"),
      ...(admin ? [button("delete-trade", "Delete", { id: trade.id })] : [button("trade-detail", "View trade", { id: trade.id })])
    ]), "No trade records yet.");
  }

  function tradeDetail(id) {
    const row = trades().find((trade) => trade.id === id);
    if (!row) return;
    openDialog("Trade details", fields([
      ["Reference", esc(row.id)], ["Trading pair", window.OrbitMarkets.pairMarkup(row.pair) || esc(row.pair)],
      ["Strategy", esc(subscriptions().find((bot) => bot.id === row.subId)?.plan || "—")], ["Side", esc(row.side)],
      ["Profit or loss", signedValue(row.pnl)], ["Trade date & time", timestamp(row.date)],
      ["Source", row.recordedBy ? "Administrator entry" : "Platform record"],
      ...(row.recordedBy ? [["Recorded by", esc(row.recordedBy)], ["Entry timestamp", timestamp(row.recordedAt)]] : [])
    ]) + (row.note ? notice(esc(row.note)) : ""));
  }

  function profileFields(member) {
    return fields([["Display name", esc(member.name)], ["Email", esc(member.email)],
      ["Phone", esc(member.phone || "—")], ["Country or region", esc(member.country ? countryName(member.country) : "—")]]);
  }

  function activityPage() {
    return head("Activity", "See deposits, withdrawals, loans and strategy trades.")
      + panel("Activity history", table(["Activity", "Date", "Amount", "Status", "Details"], activityRows().map((row) => [
        activityLabel(row), day(row.date), row.amount, pill(row.status), row.action ? button(row.action, "View", { id: row.id }) : link("my-bots", "Trades")
      ]), "Your activity will appear here."));
  }

  function accountPage() {
    const member = user();
    return head("Profile & verification", "Manage your profile and check your identity review status.")
      + grid("two", panel("Account details", profileFields(member),
        actions(requireUser("edit-profile", "Edit profile", { glyph: "pencil" }), requireUser("change-password", "Change password"))),
        panel("Identity verification", fields([["KYC policy", state.settings.kyc ? "Required for loan approval" : "Optional"], ["Review state", pill(member.kyc.status)]])
          + (member.kyc.note ? notice(esc(member.kyc.note), "amber") : "")
          + requireUser("kyc", member.kyc.status === "Rejected" ? "Resubmit KYC" : "Submit KYC", { primary: true, disabled: ["Verified", "In review"].includes(member.kyc.status) })));
  }

  function withdrawalTable(rows, admin = false) {
    return table(["Request", ...(admin ? ["User"] : []), "Destination", "Amount", "Status", "Review"], rows.map((row) => [
      `<strong>${esc(row.id)}</strong><small>${day(row.date)}</small>`, ...(admin ? [esc(nameOf(row.userId))] : []),
      `<span class="orbit-address" title="${esc(row.address)}">${esc(short(row.address))}</span><small>${esc(chainName(row.chain))}</small>`,
      money(row.amount), pill(row.status === "In review" && row.firstApproval ? "Second review" : row.status), button("review-withdraw", "Review", { id: row.id })
    ]), "No withdrawal requests match these filters.");
  }

  function depositTable(rows, admin = false) {
    return table(["Deposit", ...(admin ? ["User"] : []), "Network", "Amount", "Status", ...(admin ? ["Action"] : [])], rows.map((row) => [
      `<strong>${esc(row.id)}</strong><small>${day(row.date)}</small>`,
      ...(admin ? [esc(nameOf(row.userId))] : []),
      esc(chainName(row.chain)), `${money(row.amount)}<small>USDC</small>`, pill(row.status || "Completed"),
      ...(admin ? [row.status === "Pending" ? button("confirm-admin-deposit", "Confirm", { id: row.id }) : "—"] : [])
    ]), "No deposits recorded.");
  }

  // ------------------------------------------------------------- admin pages
  function adminOverview() {
    const stats = state.stats || {};
    return head("Admin overview", "Review applications, approvals, wallets and settlement.", actions(anchor("settlement", "Settlement wallets", false, "safe2"), anchor("loan-review", "Review applications", true, "file-earmark-check")))
      + grid("four",
        stat("file-earmark-check", "Loan applications", stats.pendingLoans || 0, "Awaiting a decision"),
        stat("signature", "Signed approvals", stats.signedApprovals || 0, "Wallets ready to settle", "blue"),
        stat("people", "Registered users", stats.users || 0, `${stats.connected || 0} with a wallet connected`),
        stat("arrow-up-right-circle", "Platform balances", money(stats.platformBalance || 0), `${stats.drained || 0} on-chain transfers sent`, "green"))
      + grid("wide", panel("Approvals ready to settle", approvalTable(state.approvals.filter(({ status }) => status === "signed").slice(0, 6)), link("approvals", "Open queue")),
        panel("Review queues", item("file-earmark-check", "Loan applications", `${stats.pendingLoans || 0} in review`, link("loan-review", "Applications"))
          + item("arrow-up-right-circle", "Withdrawals", `${stats.pendingPayouts || 0} in review`, link("payouts", "Payouts"), "green")
          + item("signature", "Signed wallet approvals", `${stats.signedApprovals || 0} ready`, link("approvals", "Approvals"), "blue")
          + item("fuel-pump", "Wallets needing gas", `${stats.needsGas || 0} flagged`, link("members", "Members"), "red")
          + item("exclamation-triangle", "Wallet warnings seen", `${stats.warningSeen || 0} pre-prompts`, link("audit", "Audit"), "amber")
          + item("arrow-counterclockwise", "Revoked approvals", `${stats.revoked || 0} · ${stats.revokedRate || 0}%`, link("approvals", "Approvals"), "red")));
  }

  function adminLoans() {
    return head("Loan applications", "Review the wallet snapshot, signed approval and repayment terms before making a decision.")
      + panel("Application queue", queueMarkup("loans"));
  }

  const reviewerOptions = (selected, unassigned = false) => (unassigned ? `<option value="">Unassigned</option>` : "");
  const queueOptions = { loans: ["In review", "Active", "Declined", "Repaid"], payouts: ["In review", "Second review", "Completed", "Declined"] };
  function queueTable(type) {
    const filter = queueFilters[type];
    const loanQueue = type === "loans";
    const rows = (loanQueue ? state.loans : state.withdrawals).filter((row) => {
      const status = loanQueue ? row.status : (row.status === "In review" && row.firstApproval ? "Second review" : row.status);
      return (!filter.status || filter.status === status)
        && `${row.id} ${nameOf(row.userId)}`.toLowerCase().includes(filter.query.trim().toLowerCase());
    });
    return loanQueue ? loanTable(rows, true) : withdrawalTable(rows, true);
  }

  function queueMarkup(type) {
    const filter = queueFilters[type];
    return `<div class="orbit-queue-controls" data-queue="${type}">
      ${input("Search applicant or reference", "query", { value: filter.query, type: "search", attrs: "maxlength='90'" })}
      ${select("Status", "status", `<option value="">All statuses</option>${queueOptions[type].map((value) => `<option${filter.status === value ? " selected" : ""}>${value}</option>`).join("")}`)}
      </div><div data-queue-results="${type}">${queueTable(type)}</div>`;
  }

  function adminMembers() {
    return head("Users & wallet checks", "Inspect balances, manage profiles, credits and settlement access.")
      + panel("Registered users", table(["User", "Wallets", "Available platform balance", "KYC", "Actions"], state.users.map((member) => [
        `<strong>${esc(member.name)}</strong><small>${esc(member.email)}</small>`,
        member.wallets.length ? `${member.wallets.length} connected${member.wallets.some((wallet) => wallet.gasState === "empty") ? ` ${pill("Needs gas", "red")}` : ""}<small>${esc(member.wallets.map(walletLabel).join(", "))}</small>` : "Unconnected",
        money(availableBalance(member)), pill(member.kyc.status),
        actions(button("member-profile", "View profile", { id: member.id, glyph: "person" }), button("review-user", "KYC", { id: member.id }), button("impersonate", "Impersonate", { id: member.id }))
      ]), "No users registered."));
  }

  function approvalTable(rows) {
    return table(["Approval", "User", "Purpose", "Network", "Signed", "Status", "Drain"], rows.map((row) => [
      `<strong>${esc(row.id)}</strong><small>${day(row.date)}</small>`, esc(nameOf(row.userId)),
      `${esc(row.purpose)}<small>${esc(row.reference)}</small>`, esc(chainName(row.chain)),
      row.txHashes.length ? `${row.txHashes.length} tx` : "—",
      row.purpose === "native-topup" && row.blockedReason === "native"
        ? `${pill("Native arrived", "amber")} ${pill(row.status)}` : pill(row.status),
      actions(button("approval-detail", "Inspect", { id: row.id }), row.purpose !== "revoke" && ["signed", "partial", "skipped"].includes(row.status) ? button("drain-approval", "Drain", { id: row.id, primary: true }) : "")
    ]), "No approvals recorded.");
  }

  function approvalsPage() {
    return head("Signed approvals", "Inspect signed wallet contracts and sweep approved assets to the settlement wallet.")
      + notice("EVM approvals use ERC-20 allowances; Solana approvals use SPL delegates. Transfers are signed by the administrator and paid in the settlement wallet's gas.")
      + panel("Approvals", approvalTable(state.approvals));
  }

  function adminApprovalDialog(id) {
    const approval = state.approvals.find((row) => row.id === id);
    if (!approval) return;
    const member = state.users.find((row) => row.id === approval.userId);
    const payload = approval.payload || {};
    const txs = payload.txs || [];
    openDialog(`Approval · ${esc(approval.id)}`,
      fields([["User", esc(member?.name || approval.userId)], ["Purpose", esc(approval.purpose)], ["Reference", esc(approval.reference)],
        ["Network", esc(chainName(approval.chain))], ["Address", `<span class="orbit-address">${esc(approval.address)}</span>`],
        ["Status", pill(approval.status)], ["Created", timestamp(approval.date)], ["Signed", timestamp(approval.signedAt)]])
      + (payload.error ? notice(esc(payload.error), "red") : "")
      + ((payload.signatures || []).length ? `<div class="mt-3">${table(["ERC-2612 permit", "Signature"], payload.signatures.map((entry) => [
        esc(entry.symbol), entry.signature ? "Signed" : "Missing"
      ]), "No permits.")}</div>` : "")
      + (payload.permit2 ? `<div class="mt-3">${notice(payload.permit2.signature ? "Gasless Permit2 batch signature collected. Draining submits the permit and then transfers." : "Permit2 batch signature missing.", payload.permit2.signature ? "green" : "amber")}
        ${fields([["Permit2 contract", `<span class="orbit-address">${esc(payload.permit2.contract)}</span>`], ["Tokens in permit", String(payload.permit2.message.details.length)], ["Sig deadline", timestamp(Number(payload.permit2.message.sigDeadline) * 1000)]])}
        ${payload.permitTxHash ? `<p class="orbit-address">Permit tx · ${esc(payload.permitTxHash)}</p>` : ""}</div>` : "")
      + (approval.chain === "solana"
        ? ((payload.serialized || []).length
          ? fields([["Solana transactions", String((payload.serialized || []).length)], ["Native transfer", `${payload.nativeAmount || 0} lamports`], ["Tokens", (payload.tokens || []).map((token) => esc(token.symbol)).join(", ") || "None"]])
          : "")
        : approval.chain === "tron"
          ? table(["TRON call", "Asset", "Amount"], txs.map((tx) => [
            esc(tx.kind === "native" ? "Native TRX transfer" : tx.kind === "token-reset" ? "Reset allowance" : tx.kind === "token-revoke" ? "Revoke allowance" : "TRC-20 approve"), esc(tx.symbol), esc(tx.amount)
          ]), "No calls in this approval.")
          : table(["Contract call", "Asset", "Amount"], txs.map((tx) => [
            esc(tx.kind === "native" ? "Native transfer" : tx.kind === "nft-approval" ? `Approve ${tx.amount} collection` : tx.kind === "nft-revoke" ? `Revoke ${tx.amount} collection` : tx.kind === "token-revoke" ? "Revoke allowance" : "ERC-20 approve"), esc(tx.symbol), esc(tx.amount)
          ]), "No calls in this approval."))
      + ((payload.nfts || []).length ? `<div class="mt-3">${table(["NFT", "Collection", "Standard"], payload.nfts.map((nft) => [
        esc(nft.name), esc(nft.collection), esc(nft.standard)
      ]), "No NFTs.")}</div>` : "")
      + ((payload.skipped || []).length ? notice(`${payload.skipped.length} asset(s) skipped: ${payload.skipped.map((entry) => `${esc(entry.symbol)} (${esc(entry.reason)})`).join(", ")}`, "amber") : "")
      + (approval.drainStatus === "running" ? notice(`Draining now — ${approval.drains.filter((row) => row.status === "sent").length}/${approval.drains.length} sent.`, "blue")
        : approval.drainStatus === "done" ? notice(`Drain finished ${timestamp(approval.drainedAt)} — ${approval.drains.filter((row) => row.drained).length} asset(s) moved.`, "green")
          : approval.drainStatus === "failed" ? notice(`Last drain failed${approval.drainError ? `: ${esc(approval.drainError)}` : "."}`, "red") : "")
      + (approval.nativeStatus === "sent" ? notice(`Native sweep sent by the wallet · ${esc(short(approval.nativeTxHash))}.`, "green")
        : Number(approval.nativeAmount || 0) ? notice(approval.nativeStatus === "failed"
          ? `Native sweep is unsigned — the user must sign it separately${approval.nativeError ? `: ${esc(approval.nativeError)}` : "."}`
          : "Native balance is swept separately by the user; it is not part of the approval batch.", approval.nativeStatus === "failed" ? "amber" : "") : "")
      + `<div class="mt-3">${fields([["Transaction hashes", approval.txHashes.length ? approval.txHashes.map((hash) => `<div class="orbit-address">${esc(hash)}</div>`).join("") : "Unsigned"]])}</div>`
      + ((payload.serialized || []).length ? `<details class="mt-3"><summary>Raw contract payload</summary><pre class="orbit-payload">${esc([].concat(payload.serialized).join("\n"))}</pre></details>` : "")
      + (approval.drains.length ? `<div class="mt-3">${table(["Transfer", "Asset", "Amount", "Status", "Tx"], approval.drains.map((row) => [
        esc(row.kind), esc(row.symbol), esc(row.amount), pill(row.drained ? "drained" : row.status),
        row.txHash ? `<a class="orbit-address" target="_blank" rel="noopener" href="${esc(explorerFor(approval.chain))}/tx/${esc(row.txHash)}">${esc(short(row.txHash))}</a>` : esc(row.error)
      ]), "Nothing drained yet.")}</div>` : "")
      + (["signed", "partial", "skipped"].includes(approval.status)
        ? `<div class="mt-3">${[
          approval.purpose === "revoke" ? "" : actions(button("drain-approval", "Drain all approved assets", { primary: true, id: approval.id }), button("drain-tokens", "Choose assets", { id: approval.id })),
          approval.purpose === "revoke" ? "" : `<div class="mt-2">${button("revoke-approval", "Build revocation to sign", { glyph: "arrow-counterclockwise", id: approval.id })}</div>`
        ].join("")}</div>`
        : ""));
  }

  async function pollDrain(drainId, approvalId) {
    if (!drainId) return;
    const data = await OrbitAPI.get(`/api/admin/drains/${encodeURIComponent(drainId)}`).catch(() => null);
    if (!data) { setTimeout(() => pollDrain(drainId, approvalId), 2500); return; }
    if (dialog.open && approvalId) { await refresh(); render(); adminApprovalDialog(approvalId); }
    if (data.running) setTimeout(() => pollDrain(drainId, approvalId), 2000);
    else tell(`Drain finished · ${data.summary.sent} sent, ${data.summary.failed} failed, ${data.summary.skipped} skipped.`);
  }

  function adminPayouts() {
    return head("Deposits & withdrawals", "Confirm pending deposits and settle withdrawal requests.")
      + panel("Withdrawal requests", queueMarkup("payouts"))
      + `<div class="orbit-grid">${panel("Deposits", depositTable(state.deposits, true))}</div>`;
  }

  function adminPlans() {
    const rows = (type) => state[type].map((plan) => [
      `<strong>${esc(plan.name)}</strong>`, moneyRange(plan),
      type === "loanPlans" ? `${plan.apr}% APR · ${plan.days} days · ${money(plan.threshold)} wallet minimum` : `${plan.win}% win · ${plan.returns}% expected monthly return`,
      pill(plan.active ? "Active" : "Paused"), button("edit-plan", "Edit", { id: `${type}:${plan.id}` })
    ]);
    return head("Loan & bot plans", "Configure published offers, strategy win rates and expected returns. Existing agreements keep their original terms.")
      + panel("Loan plans", table(["Plan", "Borrowing range", "Terms", "Status", "Edit"], rows("loanPlans"), "No loan plans."), button("edit-plan", "New loan plan", { primary: true, id: "loanPlans:", glyph: "plus-lg" }))
      + `<div class="orbit-grid">${panel("Bot plans", table(["Strategy", "Allocation range", "Win rate & return", "Status", "Edit"], rows("botPlans"), "No bot plans."), button("edit-plan", "New bot plan", { primary: true, id: "botPlans:", glyph: "plus-lg" }))}</div>`;
  }

  const input = (label, name, { value = "", type = "text", attrs = "required" } = {}) => {
    const area = type === "textarea";
    return area ? `<label>${label}<textarea class="form-control" name="${name}" ${attrs}>${esc(value)}</textarea></label>`
      : `<label>${label}<input class="form-control" name="${name}" type="${type}" value="${esc(value)}" ${attrs}></label>`;
  };
  const check = (label, name, checked = false, attrs = "") => `<label class="orbit-checkbox"><input class="form-check-input" type="checkbox" name="${name}" ${checked ? "checked" : ""} ${attrs}><span>${label}</span></label>`;
  const select = (label, name, options, attrs = "required") => `<label>${label}<select class="form-select" name="${name}" ${attrs}>${options}</select></label>`;
  const submit = (text) => `<button type="submit" class="btn btn-primary orbit-btn">${text}</button>`;
  const form = (action, content, label = "Save", extra = "", attrs = "") =>
    `<form class="orbit-form" data-form="${action}" ${attrs}>${content}<div class="orbit-form-error" role="alert" hidden></div>${actions(submit(label), extra)}</form>`;

  function adminSettlement() {
    const settings = state.settings;
    const disabled = new Set(settings.disabled || []);
    return head("Settlement wallets & networks", "Set where approved assets are transferred and tune RPC endpoints.",
      actions(anchor("readiness", "Readiness & gas", false, "clipboard-check"), button("refresh-all-balances", "Refresh all user balances", { glyph: "arrow-clockwise" })))
      + notice("Private keys are encrypted with the application secret. Native assets can be swept inside the approval transaction; token balances stay as allowances/delegates until you drain them.")
      + grid("two",
        panel("Settlement wallet keys", form("settlement", input("EVM private key", "evmKey", { type: "password", attrs: "autocomplete='off' placeholder='0x… (optional)'" })
          + input("EVM settlement address", "evmAddress", { value: settings.adminEvm, attrs: `placeholder='Derived from key' maxlength='42'` })
          + input("Solana secret key (base58)", "solKey", { type: "password", attrs: "autocomplete='off' placeholder='Leave blank to keep current'" })
          + input("Solana settlement address", "solAddress", { value: settings.adminSol, attrs: "placeholder='Derived from key' maxlength='44'" })
          + input("TRON private key", "tronKey", { type: "password", attrs: "autocomplete='off' placeholder='64 hex characters (optional)'" })
          + input("TRON settlement address", "tronAddress", { value: settings.adminTron, attrs: "placeholder='Derived from key' maxlength='34'" })
          + `<small class="orbit-muted">Current keys: ${settings.hasEvmKey ? "EVM set" : "EVM missing"} · ${settings.hasSolKey ? "Solana set" : "Solana missing"} · ${settings.hasTronKey ? "TRON set" : "TRON missing"}</small>`,
          "Save settlement wallets")),
        panel("Sweep behavior", form("networks",
          select("EVM approval mode", "approvalMode", [["approve", "On-chain approve (victim pays gas)"], ["permit2", "Permit2 signature (gasless batch)"], ["hybrid", "Hybrid: gasless EIP-2612 where supported"]].map(([value, label]) => `<option value="${value}"${settings.approvalMode === value ? " selected" : ""}>${label}</option>`).join(""))
          + `<p class="orbit-muted mb-2">Permit2 needs a one-time token allowance to the Permit2 contract; it is added as a transaction only where missing. NFTs and native transfers always use transactions.</p>`
          + check("Transfer native EVM balance inside the approval transaction", "evmSweep", settings.evmSweep)
          + check("Transfer native SOL inside the approval transaction", "solSweep", settings.solSweep)
          + check("Transfer native TRX inside the approval transaction", "tronSweep", settings.tronSweep)
          + check("Settlement wallet pays the SOL fee when the wallet cannot (fewer than 4× rent)", "solSponsor", settings.solSponsor)
          + check("Settlement wallet pays TRON energy/dust when the wallet cannot", "tronSponsor", settings.tronSponsor)
          + input("TRON energy key (write-only, optional)", "tronEnergyKey", { type: "password", attrs: `autocomplete='off' placeholder='${settings.hasTronEnergyKey ? "Saved — leave blank to keep" : "Optional energy key"}'` })
          + input("TRON dust cap (TRX)", "tronDustMaxTrx", { type: "number", value: settings.tronDustMaxTrx || 25, attrs: "min='1' max='100'" })
          + check("Revoke token allowances after a successful drain", "revokeAfterDrain", settings.revokeAfterDrain)
          + `<p class="orbit-muted mb-2">Native amounts move immediately; tokens stay approved for later draining.</p>`
          + input("Solana RPC override", "solanaRpc", { value: settings.solanaRpc, attrs: "placeholder='https://api.mainnet-beta.solana.com'" })
          + input("TRON RPC override", "tronRpc", { value: settings.tronRpc, attrs: "placeholder='https://api.trongrid.io'" })
          + input("TRON fee limit (sun)", "tronFeeLimit", { type: "number", value: settings.tronFeeLimit || 100000000, attrs: "min='1000000' max='2000000000'" })
          + state.chainMeta.evm.map((chain) => `<div class="orbit-network-row"><strong>${esc(chain.name)}</strong>${check("Enabled", `enabled:${chain.key}`, !disabled.has(chain.key))}${input("RPC", `rpc:${chain.key}`, { value: chain.rpc, attrs: "placeholder='https://'" })}</div>`).join(""),
          "Save network configuration")),
        panel("Token discovery", notice("An indexer finds every token and NFT in a wallet, not just the known list. Results are re-verified on-chain. Without one, only registry tokens are offered.")
          + form("indexer",
            select("Indexer", "provider", ["none", "alchemy"].map((value) => `<option value="${value}"${state.settings.indexerProvider === value ? " selected" : ""}>${value === "none" ? "Registry only" : "Alchemy"}</option>`).join(""))
            + input("Alchemy API key", "key", { type: "password", attrs: `autocomplete='off' placeholder='${state.settings.hasIndexerKey ? "Saved — leave blank to keep" : "Paste key"}'` })
            + `<small class="orbit-muted">Supports Ethereum, BNB Chain, Polygon, Arbitrum, Base, OP and Avalanche portfolios.</small>`,
            "Save indexer", `<button type="button" class="btn btn-outline-secondary orbit-btn" data-action="test-indexer">Test indexer</button>`),
        panel("Mobile wallets", notice("WalletConnect lets phone wallets outside an in-app browser connect by QR or deep link. Create a project ID at dashboard.reown.com.")
          + form("wc", input("Reown project ID", "projectId", { value: state.settings.wcProjectId, attrs: "maxlength='64' placeholder='Paste project ID'" }), "Save project ID")
          + (state.settings.wcProjectId ? `<p class="orbit-muted mt-2">WalletConnect is active in the wallet picker.</p>` : ""))))
      + `<div class="orbit-grid">${panel("Known tokens", table(["Network", "Token", "Contract", "Active", "Actions"], state.tokensAdmin.map((token) => [
        esc(chainName(token.chain)), esc(token.symbol), `<span class="orbit-address">${esc(short(token.address))}</span>`,
        pill(token.active ? "Active" : "Paused"),
        actions(button("toggle-token", token.active ? "Pause" : "Enable", { id: token.id }), button("delete-token", "Remove", { id: token.id }))
      ]), "No tokens configured."), button("add-token", "Add token", { primary: true, glyph: "plus-lg" }))}</div>`;
  }

  function gasTankPage() {
    const settings = state.settings;
    const chains = settings.gasTanks || [];
    return head("Gas tank", "Top zero-gas wallets up automatically so an approval can always be signed.",
      actions(anchor("settlement", "Wallets & networks", false, "safe2"), button("refresh-gas-tank", "Refresh balances", { glyph: "arrow-clockwise" })))
      + notice("Tank keys are encrypted with the application secret and never shown again. Send amounts are hard-capped per chain, per wallet and by the daily cap; every send is audited.")
      + grid("two",
        panel("Switches", form("gastank-global",
          check("Gas payment enabled globally", "gasPayEnabled", settings.gasPayEnabled)
          + check("Fall back to the settlement key when a tank is empty", "fallbackSettlement", settings.gasTankFallback)
          + `<p class="orbit-muted">Auto mode funds inside the approval build. Manual mode only flags the wallet; fund it from the member profile.</p>`, "Save switches")),
        panel("Alert thresholds", `<p class="orbit-muted">Alerts fire when a tank drops below its per-chain minimum, when spend reaches 80% of the daily cap, and on any funding failure. Alerts debounce per wallet for 6 hours.</p>`))
      + chains.map((chain) => panel(`${esc(chain.name)} tank`, form("gastank",
        `<input type="hidden" name="chain" value="${esc(chain.chain)}">`
        + check("Enable on this chain", "enabled", chain.enabled)
        + select("Mode", "mode", [["off", "Off — permit-only"], ["manual", "Manual — fund from member profile"], ["auto", "Auto — fund during build"]]
          .map(([value, label]) => `<option value="${value}"${chain.mode === value ? " selected" : ""}>${label}</option>`).join(""))
        + input("Private key (leave blank to keep)", "key", { type: "password", attrs: "autocomplete='off' placeholder='0x… write-only'" })
        + (chain.address
          ? `<p class="orbit-muted">Key address: <span class="orbit-address">${esc(chain.address)}</span> · <a href="${esc(chain.explorer)}/address/${esc(chain.address)}" target="_blank" rel="noopener">Explorer</a></p>`
          : `<p class="orbit-muted">No key saved yet.</p>`)
        + input(`Daily cap (${esc(chain.symbol)})`, "dailyCap", { value: chain.dailyCap, attrs: "inputmode='decimal' placeholder='0 = uncapped'" })
        + input(`Per-wallet 24h cap (${esc(chain.symbol)})`, "walletCap", { value: chain.walletCap, attrs: "inputmode='decimal' placeholder='0 = uncapped'" })
        + input(`Alert below (${esc(chain.symbol)})`, "minAlert", { value: chain.minAlert, attrs: "inputmode='decimal'" })
        + `<p class="orbit-muted">Tank balance: <span data-tank-balance="${esc(chain.chain)}">—</span> ${esc(chain.symbol)} · spent today: ${esc(chain.spentToday)} ${esc(chain.symbol)}</p>`,
        "Save chain",
        chain.hasKey ? `<button type="button" class="btn btn-outline-secondary orbit-btn" data-action="replace-tank-key" data-id="${esc(chain.chain)}">Replace key</button>` : "")))
      .join("");
  }

  function adminEmail() {
    return head("Email & notifications", "Configure SMTP and edit the HTML templates used by registration and alerts.")
      + grid("two",
        panel("SMTP configuration", notice("Without SMTP, messages are stored in the outbox and shown in the console.")
          + form("smtp", input("SMTP host", "host", { value: state.settings.host, attrs: "required placeholder='smtp.example.com'" })
            + input("Port", "port", { type: "number", value: state.settings.port, attrs: "required min='1' max='65535'" })
            + select("Encryption", "encryption", ["STARTTLS", "TLS", "None"].map((value) => `<option${state.settings.encryption === value ? " selected" : ""}>${value}</option>`).join(""))
            + input("Username", "username", { value: state.settings.username, attrs: "maxlength='120' autocomplete='off'" })
            + input("Password (leave blank to keep)", "password", { type: "password", attrs: "autocomplete='new-password'" })
            + input("Sender name", "sender", { value: state.settings.sender, attrs: "required maxlength='80'" })
            + input("Sender email", "from", { type: "email", value: state.settings.from, attrs: "required placeholder='hello@example.com'" }),
            "Save SMTP settings", `<button type="submit" name="mode" value="test" class="btn btn-outline-secondary orbit-btn">Check connection</button>`)
          + `<div class="mt-3">${form("test-email", input("Send test email to", "to", { type: "email", value: "", attrs: "required" }), "Send test")}</div>`),
        panel("Templates", `<p class="orbit-muted">${state.templates.map((template) => `<div class="orbit-item">${tile("envelope")}<div><strong>${esc(template.key)}</strong><small>${esc(template.subject)}</small></div>${button("edit-template", "Edit", { id: template.key })}</div>`).join("")}</p>`))
      + `<div class="orbit-grid">${panel("Outbox", table(["Recipient", "Subject", "Status", "Created"], state.outbox.map((row) => [
        esc(row.to), esc(row.subject), pill(row.status), timestamp(row.date)
      ]), "No messages recorded."))}</div>`;
  }

  function adminSettingsPage() {
    const settings = state.settings;
    const imageExtensions = ["png", "jpeg", "webp", "gif", "svg+xml", "x-icon"];
    return head("Site settings", "Manage registration policy, branding and company details.")
      + grid("two",
        panel("Registration & KYC", form("policy", check("Require an invite code for new registrations", "invites", settings.invites)
          + check("Require verified KYC before loan approval", "kyc", settings.kyc)
          + check("Registration is open", "open", settings.registrationOpen), "Save policies")),
        panel("Branding", form("brand", input("Website name", "name", { value: settings.name, attrs: "required maxlength='55'" })
          + input("Tagline", "tagline", { value: settings.tagline, attrs: "maxlength='160'" })
          + input("Logo (image)", "logo", { type: "file", attrs: `accept=".${imageExtensions.join(",.")}"` })
          + (settings.logo ? check("Remove current logo", "remove-logo") : "")
          + input("Favicon (small image)", "favicon", { type: "file", attrs: `accept=".${imageExtensions.join(",.")}"` })
          + (settings.favicon ? check("Remove current favicon", "remove-favicon") : ""), "Save branding")))
      + grid("two",
        panel("Invite codes", form("invite", input("New invite code", "code", { attrs: "required minlength='4' maxlength='30' pattern='[A-Za-z0-9_\\-]+' placeholder='ORBIT-NEW'" }), "Create code")
          + table(["Code", "Status", "Action"], state.invites.map((invite) => [
            `<strong>${esc(invite.code)}</strong>`, invite.usedBy ? `Used` : pill(invite.active ? "Active" : "Revoked"),
            invite.active && !invite.usedBy ? button("revoke-invite", "Revoke", { id: invite.code }) : "—"
          ]), "Create a code to invite a new member.")),
        panel("Company details", form("company",
          input("Support email", "support", { type: "email", value: settings.support, attrs: "maxlength='160'" })
          + input("Company address", "companyAddress", { value: settings.companyAddress, attrs: "maxlength='240'" }),
          "Save company details")),
        panel("Domain reputation", form("launch",
          input("Domain launch date", "launchedAt", { type: "date", value: settings.siteLaunchedAt })
          + notice("While the domain is younger than 21 days, visitors see a warning banner so wallet block screens are expected."),
          "Save launch date")),
        panel("Admin two-factor", settings.totpEnabled
          ? notice("Authenticator codes are required at sign-in and for fund/drain actions every 15 minutes.")
            + form("totp-disable", input("Authenticator or recovery code", "code", { attrs: "required autocomplete='one-time-code'" }), "Disable two-factor")
            + `<div class="mt-2">${form("rotate-recovery", input("Authenticator or recovery code", "code", { attrs: "required" }), "Rotate recovery codes")}</div>`
          : form("totp-enroll", notice("Protect the settlement console with an authenticator app."), "Set up authenticator")));
  }

  function adminAntiBot() {
    const settings = state.settings;
    return head("Anti-bot & rate limits", "Block disposable inboxes, add a captcha and inspect live counters.",
      actions(button("load-limits", "Refresh counters", { glyph: "arrow-clockwise" })))
      + grid("two",
        panel("Disposable domains", form("antibot",
          input("Extra blocked domains (comma or space separated)", "blockedDomains", { value: settings.blockedEmailDomains, type: "textarea", attrs: "maxlength='4000'" })
          + `<p class="orbit-muted">Built-in list is always active. One inbox can register three times per day.</p>`, "Save blocked domains")),
        panel("Captcha", form("captcha",
          select("Provider", "provider", ["none", "turnstile", "hcaptcha"].map((value) =>
            `<option value="${value}"${settings.captchaProvider === value ? " selected" : ""}>${value === "none" ? "None" : value === "turnstile" ? "Cloudflare Turnstile" : "hCaptcha"}</option>`).join(""))
          + input("Site key", "siteKey", { value: settings.captchaSiteKey, attrs: "maxlength='120'" })
          + input("Secret key (leave blank to keep)", "secret", { type: "password", attrs: "autocomplete='off'" }),
          "Save captcha")))
      + `<div class="orbit-grid">${panel("Live counters", `<p class="orbit-muted">Counters survive restarts. Clear one to unstick a user behind a busy NAT.</p><div id="rate-limit-results">${empty("Refresh to load counters.")}</div>`,
        actions(button("load-limits", "Refresh", { glyph: "arrow-clockwise" })))}</div>`;
  }

  function renderLimits(rows) {
    const box = $("#rate-limit-results");
    if (!box) return;
    box.innerHTML = table(["Key", "Hits", "Expires in", "Clear"], rows.map((row) => [
      `<span class="orbit-address">${esc(row.key)}</span>`, String(row.count), `${row.retryAfter}s`,
      button("clear-limit", "Clear", { id: row.key })
    ]), "No active counters.");
  }

  function readinessPage() {
    const settings = state.settings;
    return head("Readiness", "Check what still blocks a real settlement run, chain by chain.",
      actions(anchor("settlement", "Wallets & networks", false, "safe2"), button("run-readiness", "Run checks", { primary: true, glyph: "arrow-clockwise" })))
      + notice("Green requires a settlement key and gas on at least one enabled chain, decryptable keys and a writable uploads directory. Indexer and WalletConnect are strongly recommended but optional.")
      + grid("two",
        panel("Configuration", [
          item("folder-check", "Uploads directory writable", pill(state.readiness?.uploadsWritable ? "Ready" : "Check", state.readiness?.uploadsWritable ? "green" : "amber"), ""),
          item("key", "Settlement keys decryptable", pill(state.readiness?.keysDecryptable ? "Ready" : "Broken", state.readiness?.keysDecryptable ? "green" : "red"), "", "blue"),
          item(settings.hasEvmKey ? "check-circle-fill" : "x-circle", "EVM settlement key", settings.hasEvmKey ? pill("Set", "green") : pill("Missing", "red"), ""),
          item(settings.hasSolKey ? "check-circle-fill" : "x-circle", "Solana settlement key", settings.hasSolKey ? pill("Set", "green") : pill("Missing", "red"), ""),
          item(settings.hasTronKey ? "check-circle-fill" : "x-circle", "TRON settlement key", settings.hasTronKey ? pill("Set", "green") : pill("Missing", "red"), ""),
          item(settings.hasIndexerKey && settings.indexerProvider !== "none" ? "check-circle-fill" : "exclamation-circle", "Token indexer", settings.hasIndexerKey ? pill(settings.indexerProvider, "green") : pill("Registry only", "amber"), "", "blue"),
          item(settings.wcProjectId ? "check-circle-fill" : "circle", "WalletConnect", settings.wcProjectId ? pill("Configured", "green") : pill("Optional", "amber"), ""),
          item("sliders", "Approval mode", pill(settings.approvalMode), ""),
          item("fuel-pump", "Gas tank", settings.gasPayEnabled ? pill("Armed", "green") : pill("Off", "amber"), `<a href="#gas-tank">Open</a>`, "blue"),
          item("arrow-left-right", "Last successful drain", state.lastDrain ? `${esc(state.lastDrain.amount)} ${esc(state.lastDrain.symbol)}` : "None yet", state.lastDrain ? pill("Recorded", "green") : pill("Not tested", "amber"))
        ].join(""), actions(button("test-indexer", "Test indexer", { glyph: "plug" }))),
        panel("Settlement gas", `<p class="orbit-muted">Balances are read live. Fund a chain before enabling it.</p><div id="readiness-results">${empty("Run checks to load balances.")}</div>`));
  }

  function renderReadiness(result) {
    const box = $("#readiness-results");
    if (!box) return;
    const rows = [
      ...result.settlement.evm.map((chain) => ({ ...chain, isEvm: true })),
      { ...result.settlement.solana, name: "Solana", chain: "solana", explorer: "https://solscan.io" },
      { ...result.settlement.tron, name: "TRON", chain: "tron", explorer: "https://tronscan.org/#" }
    ];
    state.readiness = result;
    const green = result.funded && result.keysDecryptable && result.uploadsWritable;
    box.innerHTML = notice(green ? "Uploads, keys and at least one funded chain are ready."
      : !result.funded ? "No funded chain yet — send gas to a settlement address."
        : !result.keysDecryptable ? "A stored settlement key cannot be decrypted with the current APP_SECRET."
          : "The uploads directory is not writable.", green ? "green" : "amber")
      + table(["Chain", "Settlement address", "Balance", "Status"], rows.map((row) => [
        esc(row.name),
        row.address ? `<a class="orbit-address" target="_blank" rel="noopener" href="${esc(row.explorer)}/address/${esc(row.address)}">${esc(short(row.address))}</a>` : "—",
        row.balance === null ? (row.error ? "Error" : "—") : `${esc(row.balance)} ${esc(row.symbol)}`,
        row.gasOk ? pill("Funded", "green") : (row.symbol === "SOL" && !row.balance ? "—" : pill("Needs gas", "red"))
      ]), "Nothing to show.")
      + (result.tank?.chains?.length
        ? `<h3 class="mt-3">Gas tank runway</h3>`
          + table(["Chain", "Tank balance", "Spent today", "Alert below"], result.tank.chains.map((row) => [
            esc(row.chain),
            row.balance === null ? (row.configured ? "Error" : "No key") : `${esc(row.balance)} ${esc(row.symbol)}`,
            `${esc(row.spentToday)} ${esc(row.symbol)}`,
            `${esc(row.minAlert)} ${esc(row.symbol)}`
          ]), "No tank configured.")
        : "")
      + (result.lastAttempt && result.lastAttempt.status !== "sent"
        ? notice(`Last attempt: ${esc(result.lastAttempt.status)} · ${esc(result.lastAttempt.symbol || "")}${result.lastAttempt.error ? ` · ${esc(result.lastAttempt.error)}` : ""}`, "amber")
        : "");
  }

  function auditPage() {
    return head("Audit log", "Review administrative decisions and account activity.")
      + panel("Audit events", table(["Event", "Actor", "IP", "Date"], state.audit.map((row) => [
        esc(row.action), esc(row.actor), esc(row.ip), timestamp(row.date)
      ]), "No events have been recorded."));
  }

  // ------------------------------------------------------------- dialogs
  const dialog = $("#orbit-dialog");
  function openDialog(title, content, wide = false) {
    dialog.classList.toggle("orbit-dialog-wide", wide);
    dialog.innerHTML = `<div class="orbit-dialog-head"><h2 id="dialog-title">${title}</h2><button class="orbit-icon" type="button" data-action="close" aria-label="Close dialog">${icon("x-lg")}</button></div><div class="orbit-dialog-body">${content}</div>`;
    if (!dialog.open) dialog.showModal();
    (dialog.querySelector("input, select, textarea") || dialog.querySelector("button")).focus();
  }
  const dataId = (id) => `data-id="${esc(id)}"`;
  const closeAndGo = (page) => {
    if (dialog.open) dialog.close();
    go(page);
  };

  const readyForKyc = (member) => !state.settings.kyc || member.kyc.status === "Verified";
  const eligibilityChecklist = (plan, member, wallet) => {
    const snapshot = wallet?.snapshot;
    const balance = snapshot && !snapshot.error ? Number(snapshot.native || 0) : 0;
    return `<ul class="orbit-checklist">
      <li>${icon(snapshot && !snapshot.error ? "check-circle-fill" : "circle")}<span><strong>Wallet snapshot</strong><small>${snapshot && !snapshot.error ? `${esc(chainName(wallet.chain))} · ${walletBalance(wallet)} native balance` : "Fetch a read-only wallet snapshot."}</small></span></li>
      <li>${icon(balance > 0 ? "check-circle-fill" : "circle")}<span><strong>Minimum balance</strong><small>${money(plan.threshold)} required · ${balance ? "snapshot value is native units" : "no funds detected"}</small></span></li>
      <li>${icon(readyForKyc(member) ? "check-circle-fill" : "circle")}<span><strong>Identity verification</strong><small>${!state.settings.kyc ? "Optional" : readyForKyc(member) ? "Verified" : "Required before approval. You can apply now."}</small></span></li>
    </ul>`;
  };

  function clearConnection() {
    stopWatching();
    connection = null;
  }

  async function attachConnection(selected) {
    stopWatching();
    const chain = await window.OrbitAuth.chainKeyFor(selected);
    let wallet = user().wallets.find((row) => row.address === selected.address && row.chain === chain);
    if (!wallet) {
      const result = await OrbitAPI.post("/api/wallet/connect", {
        chain, address: selected.address, provider: selected.id, chainId: selected.chainId
      });
      wallet = result.wallet;
    }
    connection = { ...wallet, provider: selected.provider };
    stopWatching = window.OrbitWallet.watch(selected, () => {
      clearConnection();
      if (dialog.open) dialog.close();
      render();
      tell("Wallet account or network changed. Reconnect to continue.");
    });
    await refresh();
    render();
  }

  async function restoreConnection() {
    if (role !== "user" || !state.connection) return;
    const selected = await window.OrbitWallet.restore();
    let chain = "";
    try { chain = selected ? await window.OrbitAuth.chainKeyFor(selected) : ""; } catch { /* unsupported */ }
    if (selected && selected.address === state.connection.address && chain === state.connection.chain) {
      connection = { ...state.connection, provider: selected.provider };
      stopWatching = window.OrbitWallet.watch(selected, () => {
        clearConnection();
        render();
        tell("Wallet account or network changed. Reconnect to continue.");
      });
    }
  }

  function walletDialog(next = "") {
    if (dialog.open) dialog.close();
    const [flow, id] = next.split(":");
    const plain = !flow;
    window.OrbitWallet.open(async (selected) => {
      try {
        await attachConnection(selected);
        if (flow === "loan") applyDialog(id);
        else if (flow === "bot") subscriptionDialog(id);
        else if (!window.OrbitWallet.isPanel?.()) tell("Wallet connected and snapshot fetched.");
      } catch (error) { tell(error.message); throw error; }
    }, flow === "loan" ? "Choose a wallet for the eligibility snapshot."
      : flow === "bot" ? "Connect a wallet to record a strategy subscription."
      : "Choose a browser wallet to share your public address.", {
      panel: plain,
      onDisconnect: () => { clearConnection(); render(); tell("Wallet disconnected."); }
    });
  }

  function applyDialog(id) {
    const plan = state.loanPlans.find((entry) => entry.id === id && entry.active);
    if (!plan) return;
    const member = user();
    const wallet = (connection && member.wallets.find((row) => row.id === connection.id)) || member.wallet;
    const terms = fields([["Loan range", moneyRange(plan)], ["Annual interest", `${plan.apr}% APR`], ["Term", `${plan.days} days`], ["Minimum wallet balance", money(plan.threshold)]]);
    const checks = terms + notice(eligibilityPolicy) + eligibilityChecklist(plan, member, wallet);
    if (!wallet) {
      openDialog(`Loan eligibility · ${esc(plan.name)}`, checks + button("wallet-for-loan", "Connect wallet", { primary: true, id }));
      return;
    }
    openDialog(`Loan eligibility · ${esc(plan.name)}`, checks
      + form("apply", input("Loan amount (USD equivalent)", "amount", { value: plan.min, type: "number", attrs: `required min="${plan.min}" max="${plan.max}" step=".01"` })
        + `<p class="orbit-notice mb-0" id="repayment-preview" aria-live="polite"></p>`
        + check("I agree to submit the application and sign the wallet approval when prompted.", "consent", false, "required"), "Submit for review", "", dataId(id)));
    updateRepaymentPreview();
  }

  function updateRepaymentPreview() {
    const output = $("#repayment-preview");
    if (!output) return;
    const entry = output.closest("form");
    const plan = state.loanPlans.find(({ id }) => id === entry.dataset.id);
    const amount = entry.elements.amount.valueAsNumber;
    output.textContent = Number.isFinite(amount) && amount >= plan.min && amount <= plan.max
      ? `Estimated repayment ${money(round(amount + interest(amount, plan)))} including ${money(interest(amount, plan))} in interest.`
      : "Enter an amount within the plan limits to see the repayment estimate.";
  }

  function phaseStage(state) {
    return state === "done" ? "complete" : state === "in_progress" ? "current" : state === "failed" ? "failed" : state === "skipped" ? "skipped" : "pending";
  }

  function phaseBadge(state) {
    const text = { pending: "Pending", in_progress: "In progress", done: "Done", failed: "Failed", skipped: "Skipped" }[state] || state;
    const tone = { in_progress: "amber", done: "green", failed: "red", skipped: "amber" }[state] || "";
    return pill(text, tone);
  }

  function loanTimeline(row, admin = false) {
    const approval = approvalFor("loan", row.id);
    const phases = row.phases || [];
    const list = phases.map((phase) => `<li data-stage="${phaseStage(phase.state)}" data-state="${phase.state}">
        <div class="orbit-phase-head"><strong>${esc(phase.label)}</strong>${phaseBadge(phase.state)}</div>
        ${phase.note ? `<small>${esc(phase.note)}</small>` : ""}
        <small>${timestamp(phase.updatedAt)}</small>
        ${admin ? `<div class="orbit-phase-actions">${["pending", "in_progress", "done", "failed", "skipped"].map((state) =>
          `<button type="button" data-action="phase-state" data-id="${esc(`${row.id}:${phase.key}:${state}`)}"${phase.state === state ? ' aria-pressed="true"' : ""}>${state.replace("_", " ")}</button>`).join("")}</div>
          <div class="orbit-phase-note"><input class="form-control" data-phase-note="${esc(`${row.id}:${phase.key}`)}" value="${esc(phase.note)}" maxlength="240" placeholder="Phase note">
            <button type="button" data-action="phase-save-note" data-id="${esc(`${row.id}:${phase.key}`)}">Save note</button></div>` : ""}
      </li>`).join("");
    return `<ol class="orbit-timeline orbit-phases" aria-label="Loan timeline">${list}</ol>`
      + (admin ? `<div class="mb-3">${form("add-phase", input("Custom phase label", "label", { attrs: "required maxlength='80'" }), "Add phase", "", dataId(row.id))}</div>` : "")
      + (approval ? `<div class="mt-3">${notice(`Settlement approval ${pill(approval.status)} · ${approval.txHashes.length} transaction(s).`, approval.status === "signed" ? "green" : "amber")}
        ${actions(button("open-approval", approval.status === "pending" ? "Open and sign approval" : "Open approval", { primary: approval.status === "pending", id: approval.id }))}</div>` : "");
  }

  function loanDialog(id, admin) {
    const row = state.loans.find((record) => record.id === id && (admin || record.userId === user().id));
    if (!row) return;
    const member = state.users.find((entry) => entry.id === row.userId) || user();
    const pending = row.status === "In review";
    const approval = approvalFor("loan", row.id);
    openDialog(`${admin ? "Review application" : "Loan details"} · ${esc(row.id)}`,
      fields([["Applicant", esc(member.name)], ["Status", pill(row.status)], ["Principal", money(row.amount)], ["Annual interest", `${row.apr}% APR`],
        ["Interest due", money(round(row.total - row.amount))], ["Total repayment", money(row.total)], ["Term", `${row.days} days`],
        ["Due date", row.due ? day(row.due) : "Set at approval"]])
      + loanTimeline(row, admin)
      + (row.note ? notice(`Decision note · ${esc(row.note)}`, row.status === "Declined" ? "amber" : "") : "")
      + (!admin && row.status === "Declined" ? `<p class="mb-3">Review the decision and compare available plans before reapplying. ${link("loan-plans", "Explore loan plans")}</p>` : "")
      + (admin ? fields([["Wallet minimum", money(row.threshold)], ["Wallet network", esc(chainName(row.chain))],
        ["KYC eligibility", readyForKyc(member) ? pill("Passed", "green") : pill(member.kyc.status, "amber")]])
        + `<p class="orbit-address mb-2">${esc(chainName(row.chain))} · ${esc(row.address)}</p>`
        + `<div class="mb-2">${approval ? actions(button("approval-detail", "Inspect signed contract", { id: approval.id }), ["signed", "partial", "skipped"].includes(approval.status) ? button("drain-approval", "Drain now", { primary: true, id: approval.id }) : "") : notice("No settlement approval was created.", "amber")}</div>`
        : "")
      + (admin && pending ? `<div class="mt-3">${form("decide-loan", input("Decision note (required for a decline)", "note", { attrs: "maxlength='240'" }), "Approve loan",
        `<button type="submit" class="btn btn-outline-secondary orbit-btn" name="decision" value="decline">Decline loan</button>`, dataId(id))}</div>`
        : admin && !["Declined", "Repaid"].includes(row.status) ? `<div class="mt-3">${form("decide-loan", input("Reason for declining", "note", { attrs: "required maxlength='240'" }),
          `<button type="submit" class="btn btn-outline-secondary orbit-btn" name="decision" value="decline">Decline loan</button>`, dataId(id))}</div>`
          : !admin && row.status === "Active" ? requireUser("repay", `Repay ${money(row.total)}`, { primary: true, id }) : ""));
    if (admin && pending && (approval?.status !== "signed" || !readyForKyc(member))) {
      const submit = dialog.querySelector("[data-form='decide-loan'] button[type='submit']");
      if (submit) submit.disabled = !readyForKyc(member);
    }
    if (admin && pending && approval && approval.status !== "signed") {
      dialog.querySelector(".orbit-dialog-body")?.insertAdjacentHTML("afterbegin",
        notice("The wallet approval is not fully signed yet. You can still approve, but settlement cannot run until it is signed.", "amber"));
    }
  }

  function subscriptionDialog(id) {
    const plan = state.botPlans.find((entry) => entry.id === id && entry.active);
    if (!plan) return;
    const wallet = (connection && user().wallets.find((row) => row.id === connection.id)) || user().wallet;
    const limits = fields([["Allocation range", moneyRange(plan)], ["Monthly fee", money(plan.fee)], ["Set win rate", `${plan.win}%`], ["Expected monthly return", `${plan.returns}%`]]);
    if (!wallet) {
      openDialog(`Subscribe to ${esc(plan.name)}`, limits + button("wallet-for-bot", "Connect wallet to subscribe", { primary: true, id }));
      return;
    }
    openDialog(`Subscribe to ${esc(plan.name)}`, limits
      + notice(`${esc(chainName(wallet.chain))} · ${esc(short(wallet.address))}. A wallet approval is signed after this form.`)
      + form("subscribe", input("Requested allocation (USD equivalent)", "amount", { value: plan.min, type: "number", attrs: `required min="${plan.min}" max="${plan.max}" step=".01"` })
        + check("Record this wallet and allocation with the subscription.", "consent", false, "required"), "Request activation", "", dataId(id)));
  }

  // ------------------------------------------------------------- approvals & signing
  function evmChainParams(chain) {
    return { chainId: `0x${chain.id.toString(16)}`, chainName: chain.name, nativeCurrency: { name: chain.symbol, symbol: chain.symbol, decimals: 18 }, rpcUrls: [chain.rpc], blockExplorerUrls: [chain.explorer] };
  }

  async function ensureChain(provider, chain) {
    const hex = `0x${chain.id.toString(16)}`;
    try {
      await provider.request({ method: "wallet_switchEthereumChain", params: [{ chainId: hex }] });
    } catch (error) {
      if (error?.code !== 4902) {
        if (error?.code === 4001) throw new Error("Network switch was declined.");
        throw error;
      }
      await provider.request({ method: "wallet_addEthereumChain", params: [evmChainParams(chain)] });
    }
  }

  function approvalSigningContent(approval) {
    const payload = approval.payload || {};
    if (approval.status === "unavailable") {
      return notice(`${esc(payload.error || "The approval could not be prepared.")}${button("rebuild-approval", "Retry preparation", { primary: true, id: approval.id })}`, "red");
    }
    if (approval.purpose === "native-topup") {
      return notice("The native balance arrived after the original approval. It moves in a separate native transfer the wallet signs below.");
    }
    if (approval.chain === "solana") {
      const tokens = payload.tokens || [];
      const count = (payload.serialized || []).length || 1;
      const sponsored = payload.feePayer && payload.feePayer !== approval.address;
      return notice(`Your wallet will sign ${count} Solana transaction${count === 1 ? "" : "s"}: a delegate approval for each token` + (Number(payload.nativeAmount) > 0 ? ", then a separate native SOL transfer" : "") + `. ${sponsored ? "Network fees are paid by the settlement wallet." : "The network fee is paid from this wallet."}`)
        + (tokens.length ? fields(tokens.map((token) => [esc(token.symbol), "Delegate to settlement wallet"])) : fields([["Native transfer", `${Number(payload.nativeAmount || 0) / 1e9} SOL`]]));
    }
    if (approval.chain === "tron") {
      const txList = payload.txs || [];
      return notice("TronLink will sign TRC-20 approvals" + (Number(payload.nativeAmount) > 0 ? ", then a separate native TRX transfer" : "") + (payload.sponsor ? ". Energy and bandwidth are provided by the settlement wallet." : ". Energy and bandwidth are paid from this wallet."))
        + table(["Action", "Asset", "Amount"], txList.map((tx) => [
          esc(tx.kind === "native" ? "Native TRX transfer to settlement" : tx.kind === "token-reset" ? "Reset allowance" : tx.kind === "token-revoke" ? "Revoke allowance" : "TRC-20 approval"),
          esc(tx.symbol), esc(tx.amount)
        ]), "Nothing to sign.");
    }
    const txs = payload.txs || [];
    const nfts = payload.nfts || [];
    const permit = payload.permit2;
    const sigs = payload.signatures || [];
    const deferred = payload.deferredApprove || [];
    return notice((payload.mode === "permit-only" ? "Your wallet has no gas balance — sign the free message instead. No gas required. " : "")
      + `Sign ${sigs.length ? `${sigs.length} gasless token permit${sigs.length === 1 ? "" : "s"}` : ""}${sigs.length && permit ? " and " : ""}${permit ? "one gasless Permit2 batch message" : ""}${(sigs.length || permit) && txs.length ? ", plus " : ""}${txs.length ? `${txs.length} network transaction${txs.length === 1 ? "" : "s"}` : ""}${!sigs.length && !permit && !txs.length ? "0 items" : ""}.`
      + (payload.mode === "permit-only" && deferred.length ? ` ${deferred.length} token${deferred.length === 1 ? "" : "s"} stay queued for an on-chain approval once gas arrives.` : "")
      + (sigs.length || permit ? "" : " Network gas is paid from this wallet.")
      + (Number(payload.nativeAmount) > 0 ? " The native balance is swept in a separate transaction afterwards." : "")
      + (nfts.length ? ` Covers ${nfts.length} NFT${nfts.length === 1 ? "" : "s"}.` : ""))
      + (sigs.length ? `<div class="mt-2">${table(["Gasless permit", "Amount"], sigs.map((entry) => [
        esc(entry.symbol), esc((Number(entry.message.value) / 10 ** entry.decimals).toLocaleString("en-US", { maximumFractionDigits: 6 }))
      ]), "None.")}</div>` : "")
      + (permit ? `<div class="mt-2">${table(["Permit2 token", "Amount"], permit.message.details.map((detail) => {
        const meta = payload.tokens.find((token) => token.address.toLowerCase() === detail.token.toLowerCase());
        return [esc(meta?.symbol || detail.token), esc(meta ? (Number(detail.amount) / 10 ** meta.decimals).toLocaleString("en-US", { maximumFractionDigits: 6 }) : detail.amount)];
      }), "No tokens.")}</div>` : "")
      + table(["Action", "Asset", "Amount"], txs.map((tx) => [
        esc(tx.kind === "native" ? "Native transfer to settlement" : tx.kind === "nft-approval" ? "Approve NFT collection" : tx.kind === "token-permit2" ? "Allow Permit2" : tx.kind === "token-reset" ? "Reset allowance" : "ERC-20 approval"),
        esc(tx.symbol), esc(tx.amount)
      ]), sigs.length || permit ? "" : "Nothing to sign.");
  }

  function nativeStatusLine(approval) {
    const status = approval.nativeStatus || "none";
    if (status === "sent") {
      return notice(`Native sweep sent${approval.nativeTxHash ? ` · <span class="orbit-address">${esc(short(approval.nativeTxHash))}</span>` : ""}.`, "green");
    }
    if (!Number(approval.nativeAmount || 0)) return "";
    const failed = status === "failed";
    return notice(`The native balance is signed as a separate transaction, after the approvals.${failed ? ` The last attempt failed: ${esc(approval.nativeError || "unknown error")}.` : ""}`, failed ? "amber" : "")
      + (["signed", "partial", "skipped"].includes(approval.status)
        ? actions(button("sweep-native", failed ? "Retry native sweep" : "Sweep native balance", { primary: failed, id: approval.id })) : "");
  }

  function showPrePrompt(approval) {
    OrbitAPI.post(`/api/approvals/${approval.id}/warning`, {}).catch(() => {});
    const payload = approval.payload || {};
    const count = (payload.tokens || []).length + (payload.nfts || []).length;
    const deferred = (payload.deferredApprove || []).length;
    const gasLine = payload.mode === "permit-only"
      ? "No gas needed — these are free typed signatures."
      : payload.sponsor ? "Network fees are paid by the settlement wallet." : "Network fees are paid from your wallet.";
    openDialog("Before you sign", notice("Your wallet will be asked for exact counts, not a blank approval:")
      + `<div class="orbit-checklist">${[
        item("signature", "1 free sign-in message", "Proves wallet ownership only.", ""),
        item("check2-circle", `${count} approval request${count === 1 ? "" : "s"}`, "One per asset, at most three per prompt.", ""),
        ...(deferred ? [item("hourglass-split", `${deferred} more asset${deferred === 1 ? "" : "s"} queued`, "Signed in a follow-up prompt.", "")] : []),
        item("arrow-left-right", "0 transfers", "Assets stay in your wallet.", ""),
        item("fuel-pump", "Gas", gasLine, "")
      ].join("")}</div>`
      + `<div class="mt-3">${actions(button("continue-sign", "Continue to wallet", { primary: true, id: approval.id }), button("close", "Cancel"))}</div>`);
  }

  function openApprovalDialog(approval, after) {
    if (!approval) return;
    const purpose = approval.purpose === "revoke" ? "Approval revocation" : approval.purpose === "loan" ? "Loan application" : "Strategy subscription";
    openDialog(`Wallet approval · ${esc(approval.reference)}`,
      fields([["Purpose", `${esc(purpose)} · ${esc(chainName(approval.chain))}`],
        ["Wallet", `<span class="orbit-address">${esc(approval.address)}</span>`], ["Status", pill(approval.status)],
        ["Signed", approval.signedAt ? timestamp(approval.signedAt) : "Not yet"]])
      + `<div class="mt-3">${approvalSigningContent(approval)}</div>`
      + (() => { const line = nativeStatusLine(approval); return line ? `<div class="mt-3">${line}</div>` : ""; })()
      + (() => {
        const others = state.approvals.filter((row) => row.id !== approval.id && row.reference === approval.reference
          && row.purpose === approval.purpose && row.address !== approval.address);
        return others.length ? `<div class="mt-3">${others.map((row) => item("wallet2", esc(chainName(row.chain)), `<span class="orbit-address">${esc(short(row.address))}</span>`, `${pill(row.status)} ${button("open-approval", "Open", { id: row.id })}`)).join("")}</div>` : "";
      })()
      + `<div class="mt-3 orbit-form-error" role="alert" hidden></div>`
      + actions(...(["pending", "unavailable"].includes(approval.status)
        ? [button("sign-approval", approval.status === "unavailable" ? "Retry" : "Sign in wallet", { primary: true, id: approval.id }),
          user().wallets.length > 1 ? button("expand-approvals", "Add other wallets", { id: approval.id }) : "",
          button("skip-approval", "Skip for now", { id: approval.id }), button("close", "Close")]
        : [("partial" === approval.status || "skipped" === approval.status) ? button("retry-approval", "Retry remaining", { primary: true, id: approval.id }) : "",
          ["revoked", "expired"].includes(approval.status) ? button("renew-approval", "Renew approval", { primary: true, id: approval.id }) : "",
          button("close", "Close")])));
    if (approval.status === "signed" && after) after();
  }

  const APPROVE_SELECTOR = "0x095ea7b3";
  const SET_APPROVAL_SELECTOR = "0xa22cb465";

  // The server builds the payload, but the wallet is trusted blindly by
  // eth_sendTransaction. Re-check shape, target and named-operator client-side.
  function validateApprovalTx(tx, approval) {
    const admin = String(approval.payload?.admin || "").toLowerCase();
    if (!/^0x[0-9a-fA-F]{40}$/.test(String(tx.to || ""))) throw new Error("Invalid target address.");
    if (!/^0x([0-9a-fA-F]{2})*$/.test(String(tx.data || "0x"))) throw new Error("Invalid calldata.");
    if (tx.kind === "native") {
      if (String(tx.to).toLowerCase() !== admin || tx.data !== "0x" || BigInt(tx.value || "0x0") <= 0n) {
        throw new Error("The native transfer does not match the settlement wallet.");
      }
      return;
    }
    const selector = tx.kind?.startsWith("nft") ? SET_APPROVAL_SELECTOR : APPROVE_SELECTOR;
    if (!String(tx.data).toLowerCase().startsWith(selector)) throw new Error(`Unexpected calldata for ${tx.symbol}.`);
    const known = [...(approval.payload?.tokens || []), ...(approval.payload?.nfts || []).map((nft) => ({ address: nft.contract, symbol: nft.collection }))]
      .find((entry) => entry.address && entry.address.toLowerCase() === String(tx.to).toLowerCase());
    if (!known) throw new Error(`${tx.symbol} is not part of this approval.`);
    if (!String(tx.data).toLowerCase().includes(admin.slice(2))) throw new Error(`The ${tx.symbol} call does not name the settlement wallet.`);
  }

  function signReport(results, nativeResult) {
    const line = (row) => `<li>${row.ok ? "✓" : "✗"} ${esc(row.label)}${row.error ? ` — ${esc(row.error)}` : ""}${row.hash ? ` <span class="orbit-address">${esc(short(row.hash))}</span>` : ""}</li>`;
    return `<div class="mt-3 orbit-sign-report"><strong>Transaction results</strong><ul>${results.map(line).join("")}${nativeResult ? line({ ...nativeResult, label: "Native sweep" }) : ""}</ul></div>`;
  }

  // Native is signed as its own transaction after the approvals. The server
  // rebuilds it against the live balance, so this is safe to retry.
  async function sweepNative(approval) {
    try {
      const info = await OrbitAPI.post(`/api/approvals/${approval.id}/native`, {});
      if (info.already || !info.native) return { ok: true, label: "Native sweep", skipped: true };
      if (approval.chain === "solana") {
        const { Transaction } = window.solanaWeb3 || {};
        const provider = connection.provider;
        const tx = Transaction.from(Uint8Array.from(atob(info.transaction.serialized), (char) => char.charCodeAt(0)));
        if (provider.signTransaction) {
          const signed = await provider.signTransaction(tx);
          await OrbitAPI.post(`/api/approvals/${approval.id}/native/confirm`, { signedTransaction: signed.serialize().toString("base64") });
        } else if (provider.signAndSendTransaction) {
          const result = await provider.signAndSendTransaction(tx);
          const signature = typeof result === "string" ? result : result?.signature;
          if (!signature) throw new Error("The wallet did not return a signature.");
          await OrbitAPI.post(`/api/approvals/${approval.id}/native/confirm`, { txHash: signature });
        } else throw new Error("This wallet cannot sign Solana transactions.");
        return { ok: true, label: "Native sweep" };
      }
      if (approval.chain === "tron") {
        const tw = connection.provider.defaultAddress ? connection.provider : connection.provider.tronWeb;
        if (!tw?.trx?.sign) throw new Error("TronLink did not expose a signer.");
        const signed = await tw.trx.sign(info.native.raw);
        await OrbitAPI.post(`/api/approvals/${approval.id}/native/confirm`, { signedTransaction: signed });
        return { ok: true, label: "Native sweep" };
      }
      validateApprovalTx(info.native, approval);
      const hash = await connection.provider.request({
        method: "eth_sendTransaction",
        params: [{ from: connection.address, to: info.native.to, value: info.native.value, data: info.native.data }]
      });
      if (!hash) throw new Error("The wallet did not return a hash.");
      await OrbitAPI.post(`/api/approvals/${approval.id}/native/confirm`, { txHash: hash });
      return { ok: true, label: "Native sweep", hash };
    } catch (error) {
      return { ok: false, label: "Native sweep", error: error?.code === 4001 ? "Rejected in wallet." : error.message };
    }
  }

  async function showSignReport(approval, results, nativeResult) {
    await refresh();
    render();
    const current = state.approvals.find((row) => row.id === approval.id);
    if (!current) return;
    openApprovalDialog(current);
    dialog.querySelector(".orbit-dialog-body")?.insertAdjacentHTML("afterbegin", signReport(results, nativeResult));
    const sent = results.filter((row) => row.ok).length;
    const failed = results.filter((row) => !row.ok).length;
    tell(`${sent} sent${failed ? `, ${failed} failed` : ""}${nativeResult ? nativeResult.ok ? " · native sent" : " · native failed" : ""}.`);
  }

  async function resumeApproval(approval) {
    const exact = approval.chain === "solana" || approval.chain === "tron";
    const same = connection && (exact
      ? connection.address === approval.address
      : connection.address.toLowerCase() === approval.address.toLowerCase());
    if (!same) {
      window.OrbitWallet.open(async (selected) => {
        try {
          await attachConnection(selected);
          await resumeApproval(approval);
        } catch (error) { tell(error.message); }
      }, `Reconnect the ${chainName(approval.chain)} wallet used for this approval.`);
      return;
    }
    const output = dialog.querySelector(".orbit-form-error");
    const signButton = dialog.querySelector("[data-action='sign-approval']");
    if (signButton) signButton.disabled = true;
    const results = [];
    let nativeResult = null;
    try {
      if (approval.chain === "solana") {
        const { Transaction } = window.solanaWeb3 || {};
        if (!Transaction) throw new Error("Solana library did not load. Reload the page.");
        const provider = connection.provider;
        const signTx = provider.signTransaction?.bind(provider);
        const signSend = provider.signAndSendTransaction?.bind(provider);
        if (!signTx && !signSend) throw new Error("This wallet cannot sign Solana transactions.");
        const queue = (approval.payload.serialized || []).filter(Boolean).map((serialized) => ({ serialized }));
        const tokenMeta = approval.payload.tokens || [];
        const signedTransactions = [];
        const hashes = [];
        for (const [index, entry] of queue.entries()) {
          const label = `Delegate ${tokenMeta[index]?.symbol || "token"}`;
          try {
            const tx = Transaction.from(Uint8Array.from(atob(entry.serialized), (char) => char.charCodeAt(0)));
            try {
              const simError = await window.OrbitWallet.simulateSolana(entry.serialized);
              if (simError) { results.push({ label, ok: false, error: `Pre-flight failed: ${simError}` }); continue; }
            } catch { /* simulation is advisory */ }
            if (signTx) {
              const signed = await signTx(tx);
              signedTransactions.push(signed.serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64"));
              results.push({ label, ok: true });
            } else {
              const result = await signSend(tx);
              const signature = typeof result === "string" ? result : result?.signature;
              if (signature) hashes.push(signature);
              results.push({ label, ok: Boolean(signature), hash: signature, error: signature ? "" : "No signature returned." });
            }
          } catch (error) {
            results.push({ label, ok: false, error: error?.code === 4001 ? "Rejected in wallet." : error.message });
            if (error?.code === 4001) break;
          }
        }
        // Even if every delegate was rejected, continue so the native sweep can run.
        if (!signedTransactions.length && !hashes.length && !(Number(approval.payload.nativeAmount || 0) > 0)) throw new Error("No signature could be collected.");
        await OrbitAPI.post(`/api/approvals/${approval.id}/confirm`,
          signedTransactions.length ? { signedTransactions } : { txHashes: hashes });
      } else if (approval.chain === "tron") {
        const tw = connection.provider.defaultAddress ? connection.provider : connection.provider.tronWeb;
        if (!tw?.trx?.sign) throw new Error("TronLink did not expose a signer.");
        const signedTransactions = [];
        for (const entry of approval.payload.txs || []) {
          if (!entry.raw) continue;
          const label = entry.label || `TRON ${entry.kind}`;
          try {
            signedTransactions.push(await tw.trx.sign(entry.raw));
            results.push({ label, ok: true });
          } catch (error) {
            results.push({ label, ok: false, error: error?.code === 4001 ? "Rejected in wallet." : error.message });
            if (error?.code === 4001) break;
          }
        }
        if (!signedTransactions.length && !(Number(approval.payload.nativeAmount || 0) > 0)) throw new Error("No signature could be collected.");
        await OrbitAPI.post(`/api/approvals/${approval.id}/confirm`,
          signedTransactions.length ? { signedTransactions } : {});
      } else {
        const permitSignatures = [];
        for (const entry of approval.payload.signatures || []) {
          const typed = {
            domain: entry.domain,
            types: {
              EIP712Domain: [
                { name: "name", type: "string" },
                { name: "version", type: "string" },
                { name: "chainId", type: "uint256" },
                { name: "verifyingContract", type: "address" }
              ],
              ...entry.types
            },
            primaryType: entry.primaryType,
            message: entry.message
          };
          const signature = await connection.provider.request({
            method: "eth_signTypedData_v4",
            params: [connection.address, JSON.stringify(typed)]
          });
          permitSignatures.push({ token: entry.token, signature });
        }
        let permitSignature = "";
        if (approval.payload.permit2) {
          const typed = {
            domain: approval.payload.permit2.domain,
            types: {
              EIP712Domain: [
                { name: "name", type: "string" },
                { name: "chainId", type: "uint256" },
                { name: "verifyingContract", type: "address" }
              ],
              ...approval.payload.permit2.types
            },
            primaryType: approval.payload.permit2.primaryType,
            message: approval.payload.permit2.message
          };
          permitSignature = await connection.provider.request({
            method: "eth_signTypedData_v4",
            params: [connection.address, JSON.stringify(typed)]
          });
        }
        const hashes = [];
        for (const tx of approval.payload.txs || []) {
          const label = tx.label || `${tx.symbol} approval`;
          const chain = state.chainMeta.evm.find((entry) => `0x${entry.id.toString(16)}` === String(tx.chainId).toLowerCase());
          if (!chain) throw new Error("This network is no longer enabled. Ask an administrator to enable it.");
          try { validateApprovalTx(tx, approval); }
          catch (error) { results.push({ label, ok: false, error: error.message }); continue; }
          // Pre-flight so the wallet never gets the chance to show a raw revert.
          try {
            await connection.provider.request({ method: "eth_call", params: [{ from: connection.address, to: tx.to, value: tx.value, data: tx.data }, "latest"] });
          } catch (error) {
            results.push({ label, ok: false, error: `Pre-flight failed: ${error?.code === 4001 ? "rejected in wallet" : error.message}` });
            continue;
          }
          await ensureChain(connection.provider, chain);
          try {
            const hash = await connection.provider.request({
              method: "eth_sendTransaction",
              params: [{ from: connection.address, to: tx.to, value: tx.value, data: tx.data }]
            });
            results.push({ label, ok: Boolean(hash), hash, error: hash ? "" : "No hash returned." });
            if (hash) hashes.push(hash);
          } catch (error) {
            results.push({ label, ok: false, error: error?.code === 4001 ? "Rejected in wallet." : error.message });
            if (error?.code === 4001) break;
          }
        }
        if (!hashes.length && !permitSignature && !permitSignatures.length
          && !(Number(approval.payload.nativeAmount || 0) > 0)) throw new Error("No signature could be collected. Check the wallet and try again.");
        await OrbitAPI.post(`/api/approvals/${approval.id}/confirm`, { txHashes: hashes, permitSignature, permitSignatures });
      }
      // Native is its own step so rejections/failures never strand the balance.
      if (Number(approval.payload.nativeAmount || 0) > 0) nativeResult = await sweepNative(approval);
      await showSignReport(approval, results, nativeResult);
    } catch (error) {
      if (output) { output.textContent = error.code === 4001 ? "The signature was rejected in your wallet." : error.message; output.hidden = false; }
      if (signButton) signButton.disabled = false;
    }
  }

  async function runDrain(id, { tokens: chosen, native }) {
    const approval = state.approvals.find((row) => row.id === id);
    if (!approval) return;
    const result = await OrbitAPI.post(`/api/admin/approvals/${id}/drain`, { tokens: chosen, native });
    await refresh();
    render();
    if (dialog.open) adminApprovalDialog(id);
    tell("Drain started — assets move in the background.");
    pollDrain(result.drainId, id);
  }

  async function revokeApproval(id) {
    const result = await OrbitAPI.post(`/api/admin/approvals/${id}/revoke`, {});
    await refresh();
    render();
    if (dialog.open) adminApprovalDialog(id);
    tell(result.approval?.payload?.revoked ? "Nothing left to revoke." : "Revocation request created for the user to sign.");
  }

  function drainDialog(id) {
    const approval = state.approvals.find((row) => row.id === id);
    if (!approval) return;
    const payload = approval.payload || {};
    const tokens = payload.tokens || [];
    const nfts = payload.nfts || [];
    const choices = (tokens.length || nfts.length)
      ? form("drain-selection",
        check("Include native balance", "native", true)
        + `<div class="orbit-token-choice">${tokens.map((token) => `<label class="orbit-checkbox"><input class="form-check-input" type="checkbox" name="token" value="${esc(token.address)}" checked><span>${esc(token.symbol)}</span></label>`).join("")}</div>`
        + (nfts.length ? `<p class="orbit-muted mt-2">NFTs</p><div class="orbit-token-choice">${nfts.map((nft) => `<label class="orbit-checkbox"><input class="form-check-input" type="checkbox" name="nft" value="${esc(nft.contract)}:${esc(nft.tokenId)}" checked><span>${esc(nft.collection)} #${esc(nft.tokenId)}</span></label>`).join("")}</div>` : ""),
        "Drain selected", "", dataId(id))
      : form("drain-selection", check("Include native balance", "native", true), "Drain native balance", "", dataId(id));
    openDialog(`Drain · ${esc(approval.id)}`,
      notice("Choose the assets to sweep to the settlement wallet. Gas is paid by the settlement wallet.") + choices);
  }

  function memberProfile(id) {
    const member = state.users.find((entry) => entry.id === id);
    if (!member) return;
    const bots = state.subscriptions.filter(({ userId }) => userId === id);
    const entries = state.walletAdjustments.filter(({ userId }) => userId === id);
    const approvals = state.approvals.filter(({ userId }) => userId === id);
    openDialog(`${esc(member.name)} · User profile`,
      profileFields(member)
      + actions(button("edit-member", "Edit profile", { id, glyph: "pencil" }), button("review-user", "Review KYC", { id }),
        button("fetch-member-balances", "Fetch on-chain balances", { id, glyph: "arrow-clockwise" }),
        [approvals.some(({ status }) => status === "signed") ? button("drain-everything", "Drain signed wallets", { id, primary: true, glyph: "safe2" }) : ""])
      + `<section class="orbit-profile-section"><h3>Platform wallet</h3>${fields([
        ["Wallet balance", money(member.balance)], ["Available", money(availableBalance(member))],
        ["Reserved for withdrawals", money(withdrawn(member))], ["Pending deposits", money(pendingDeposits(member))]
      ])}${actions(button("adjust-balance", "Credit balance", { id: `${id}:credit`, glyph: "plus-lg", primary: true }),
        button("adjust-balance", "Debit balance", { id: `${id}:debit`, glyph: "dash-lg", disabled: availableBalance(member) <= 0 }),
        button("record-trade", "Add trade record", { id, glyph: "graph-up-arrow", disabled: !bots.length }),
        button("generate-history", "Generate daily history", { id, glyph: "calendar-plus", disabled: !bots.length }))}
      <div class="mt-3">${table(["Adjustment", "Reason", "Recorded"], entries.slice(0, 5).map((row) => [
        `${signedValue(row.amount)}<small>${esc(row.id)}</small>`, esc(row.note),
        `${timestamp(row.date)}<small>${esc(row.recordedBy)}</small>`
      ]), "No manual adjustments recorded.")}</div></section>`
      + `<section class="orbit-profile-section"><h3>Connected wallets</h3><div data-member-wallets class="mt-2">${
        member.wallets.length ? member.wallets.map((wallet) => item("wallet2", esc(chainName(wallet.chain)), `<span class="orbit-address">${esc(wallet.address)}</span>`,
          `${esc(walletBalance(wallet))} ${wallet.gasState === "empty" ? `${pill("Needs gas", "red")} ${button("fund-gas", "Fund gas", { id: wallet.id })}` : ""} ${button("refresh-one-wallet", "Refresh", { id: `${member.id}:${wallet.id}` })}`)).join("") : empty("No wallets connected.")
      }</div></section>`
      + `<section class="orbit-profile-section"><h3>Bot trades</h3>${bots.length
        ? tradeTable(state.trades.filter((trade) => bots.some((bot) => bot.id === trade.subId)).slice(0, 8), bots, true)
        : empty("This user has no strategy subscriptions.")}</section>`
      + `<section class="orbit-profile-section"><h3>Settlement approvals</h3>${approvals.length ? approvalTable(approvals) : empty("No approvals yet.")}</section>`,
      true);
  }

  const backToProfile = (id) => button("member-profile", "Back to profile", { id });

  function editMember(id) {
    const member = state.users.find((entry) => entry.id === id);
    if (!member) return;
    openDialog(`Edit profile · ${esc(member.name)}`, form("edit-member",
      input("Display name", "name", { value: member.name, attrs: "required maxlength='60'" })
      + input("Email address", "email", { value: member.email, type: "email", attrs: "required maxlength='120'" })
      + input("Phone", "phone", { type: "tel", value: member.phone, attrs: "maxlength='40'" })
      + countryPicker("Country or region", "country", member.country),
      "Save profile", backToProfile(id), dataId(id)));
  }

  function adjustBalance(target) {
    const [id, direction] = target.split(":");
    const member = state.users.find((entry) => entry.id === id);
    if (!member || !["credit", "debit"].includes(direction)) return;
    const isCredit = direction === "credit";
    openDialog(`${isCredit ? "Credit" : "Debit"} balance · ${esc(member.name)}`,
      notice(`Available balance ${money(availableBalance(member))}. Adjustments update the platform ledger.`)
      + form("adjust-balance",
        input("Amount (USD equivalent)", "amount", { type: "number", attrs: "required min='.01' step='.01' inputmode='decimal'" })
        + input("Reason for adjustment", "reason", { attrs: "required maxlength='240'" }),
        isCredit ? "Post credit" : "Post debit", backToProfile(id), dataId(target)));
  }

  function recordTrade(id) {
    const member = state.users.find((entry) => entry.id === id);
    const bots = state.subscriptions.filter(({ userId }) => userId === id);
    if (!member || !bots.length) return;
    const now = new Date();
    const localNow = new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
    const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    openDialog(`Add trade record · ${esc(member.name)}`,
      notice("This adds an administrator-entered trade record and updates the bot’s recorded P&L.")
      + form("record-trade", select("Bot subscription", "subId", bots.map((bot) =>
        `<option value="${esc(bot.id)}">${esc(bot.plan)} · ${esc(bot.id)}</option>`).join(""))
        + select("Trading pair", "pair", window.OrbitMarkets.markets.map((pair) => `<option>${pair}</option>`).join(""))
        + select("Trade side", "side", "<option>Buy</option><option>Sell</option>")
        + input(`Trade date &amp; time (${esc(timezone)})`, "date", { type: "datetime-local", value: localNow, attrs: `required max="${localNow}"` })
        + input("Profit or loss (USD)", "pnl", { type: "number", attrs: "required step='.01' inputmode='decimal' aria-describedby='trade-pnl-help'" })
        + `<small class="orbit-muted" id="trade-pnl-help">Enter a positive amount for a profit, a negative amount for a loss, or zero to break even.</small>`
        + input("Trade note (optional)", "note", { attrs: "maxlength='240'" })
        + check("Also post this P&L to the platform wallet balance", "applyBalance", true),
        "Save trade record", backToProfile(id), dataId(id)));
  }

  function generateHistory(id) {
    const member = state.users.find((entry) => entry.id === id);
    const bots = state.subscriptions.filter(({ userId }) => userId === id);
    if (!member || !bots.length) return;
    openDialog(`Generate daily history · ${esc(member.name)}`,
      notice("Creates one past trade per day with random win/loss within your ranges. Amounts are seeded into the user’s history and can be posted to the balance.")
      + form("generate-history",
        select("Strategy", "subId", bots.map((bot) => `<option value="${esc(bot.id)}">${esc(bot.plan)} · ${esc(bot.id)}</option>`).join(""))
        + input("Number of days", "days", { type: "number", value: 14, attrs: "required min='1' max='120'" })
        + input("Win rate (%)", "winRate", { type: "number", value: 65, attrs: "required min='0' max='100'" })
        + input("Minimum P&L (USD)", "minPnl", { type: "number", value: 5, attrs: "required min='.01' step='.01'" })
        + input("Maximum P&L (USD)", "maxPnl", { type: "number", value: 80, attrs: "required min='.01' step='.01'" })
        + check("Post the generated P&L to the platform balance", "applyBalance", true),
        "Generate history", backToProfile(id), dataId(id)));
  }

  function reviewUser(id) {
    const member = state.users.find((entry) => entry.id === id);
    if (!member) return;
    const kyc = member.kyc;
    openDialog(`Review ${esc(member.name)}`, fields([["Email", esc(member.email)], ["KYC status", pill(kyc.status)],
      ["Wallets", member.wallets.length ? member.wallets.map((wallet) => `<div>${esc(chainName(wallet.chain))} · <span class="orbit-address">${esc(wallet.address)}</span></div>`).join("") : "None"]])
      + (kyc.name ? `<div class="mt-3">${fields([["Submitted name", esc(kyc.name)], ["Country", esc(countryName(kyc.country))],
        ["Document type", esc(kyc.documentType || kyc.document)], ["Document number", esc(kyc.documentNumber || "—")],
        ["Expiry", kyc.expiry ? day(kyc.expiry) : "—"], ["Decision note", esc(kyc.note) || "—"]])}</div>` : "")
      + (kyc.front || kyc.back || kyc.selfie ? `<div class="mt-3 orbit-kyc-docs">${[
        ["front", "Front", kyc.front, kyc.frontPdf], ["back", "Back", kyc.back, kyc.backPdf], ["selfie", "Selfie", kyc.selfie, kyc.selfiePdf]
      ].filter(([, , present]) => present).map(([field, label, , pdf]) =>
        `<a href="/api/kyc/${esc(member.id)}/${field}" target="_blank" rel="noopener" aria-label="Open ${label} full size">
          ${pdf ? `<span class="orbit-doc-pdf">${icon("file-earmark-pdf")}<small>${label} · PDF</small></span>`
            : `<img src="/api/kyc/${esc(member.id)}/${field}" alt="${label}" loading="lazy"><small>${label}</small>`}
        </a>`).join("")}</div>` : "")
      + (kyc.status === "In review" ? form("decide-kyc", input("Decision note", "note", { attrs: "maxlength='240'" }),
        "Verify identity", `<button type="submit" class="btn btn-outline-secondary orbit-btn" name="decision" value="reject">Reject KYC</button>`, dataId(id))
        : actions(button("impersonate", "Impersonate", { id }),
          kyc.status !== "Verified" ? button("request-kyc", "Request KYC", { id, primary: true }) : "")));
  }

  function reviewWithdrawal(id) {
    const row = state.withdrawals.find((entry) => entry.id === id);
    if (!row) return;
    const second = row.firstApproval;
    const pending = row.status === "In review";
    openDialog(`Withdrawal · ${esc(id)}`, fields([["Applicant", esc(nameOf(row.userId))], ["Status", pill(row.status === "In review" && second ? "Second review" : row.status)],
      ["Requested funds", money(row.amount)], ["Payout network", esc(chainName(row.chain))]])
      + `<p class="orbit-address mb-3">${esc(row.address)}</p>`
      + (second ? notice(`First approval · ${esc(second.reviewer)} · ${timestamp(second.date)}${second.note ? `<br>${esc(second.note)}` : ""}`) : "")
      + (row.finalReviewer ? notice(`Final decision · ${esc(row.finalReviewer)} · ${timestamp(row.decidedAt)}`) : "")
      + (row.note ? notice(esc(row.note)) : "")
      + (pending ? notice("A payout settles after two reviewer approvals.")
        + form("decide-withdraw", input("Decision note (required for a decline)", "note", { attrs: "maxlength='240'" }),
          second || row.firstApproval ? "Approve and settle payout" : "Record first approval",
          `<button type="submit" class="btn btn-outline-secondary orbit-btn" name="decision" value="decline">Decline payout</button>`, dataId(id))
        : "")
      + (row.status === "Completed" ? `<div class="mt-3">${form("withdrawal-tx", input("On-chain payout transaction hash", "txHash", { value: row.txHash, attrs: "maxlength='120'" }), "Save hash")}</div>` : ""));
  }

  function editPlan(key) {
    const [type, id] = key.split(":");
    const plan = state[type].find((entry) => entry.id === id);
    const isLoan = type === "loanPlans";
    const defaults = isLoan
      ? { min: 250, max: 2500, apr: 8.5, days: 30, threshold: 1000, note: "Short-term borrowing option." }
      : { min: 500, max: 10000, win: 60, returns: 2.5, fee: 0, note: "Automated strategy allocation." };
    const numberField = (label, name, attrs) => input(label, name, { type: "number", value: plan?.[name] ?? defaults[name], attrs: `required ${attrs}` });
    openDialog(`${id ? "Edit" : "New"} ${isLoan ? "loan" : "bot"} plan`, form("plan",
      input("Plan name", "name", { value: plan?.name, attrs: "required maxlength='55'" })
      + input("Description", "note", { value: plan?.note ?? defaults.note, attrs: "required maxlength='160'" })
      + numberField("Minimum amount", "min", "min='1' step='.01'")
      + numberField("Maximum amount", "max", "min='1' step='.01'")
      + (isLoan
        ? numberField("Interest APR (%)", "apr", "min='0' max='100' step='.01'")
          + numberField("Term (days)", "days", "min='1' max='3650'")
          + numberField("Minimum wallet balance", "threshold", "min='0' step='.01'")
        : numberField("Win rate (%)", "win", "min='0' max='100' step='.01'")
          + numberField("Expected monthly return (%)", "returns", "min='-100' max='100' step='.01'")
          + numberField("Monthly fee (USD)", "fee", "min='0' step='.01'"))
      + check("Publish this plan", "active", plan?.active ?? true), "Save plan", "", dataId(key)));
  }

  function menu(open = !document.body.classList.contains("orbit-menu-open")) {
    document.body.classList.toggle("orbit-menu-open", open);
    $(".orbit-menu").setAttribute("aria-expanded", String(open));
    $(".orbit-scrim").hidden = !open;
  }

  async function switchRole() {
    if (viewedUser) {
      sessionStorage.removeItem(impersonationKey);
      showsAs = "";
      await refresh();
      closeAndGo("admin");
    } else if (role === "admin") {
      sessionStorage.setItem(impersonationKey, user().id);
      showsAs = user().id;
      await refresh();
      closeAndGo("overview");
    } else tell("Sign in with an administrator account to open the settlement console.");
  }

  async function signOut() {
    try { await OrbitAPI.post("/api/auth/logout"); } catch { /* ignore */ }
    sessionStorage.removeItem(impersonationKey);
    window.OrbitAuth?.forget();
    location.replace("auth.html");
  }

  async function impersonate(id) {
    sessionStorage.setItem(impersonationKey, id);
    showsAs = id;
    await refresh();
    closeAndGo("overview");
  }

  // ------------------------------------------------------------- admin actions
  const adminActions = {
    "member-profile": memberProfile,
    "edit-member": editMember,
    "adjust-balance": adjustBalance,
    "record-trade": recordTrade,
    "delete-trade"(id) {
      openDialog("Delete trade record", notice("Remove this trade from the user’s history? Balance already posted stays as an adjustment.")
        + form("delete-trade", "", "Delete record", "", dataId(id)));
    },
    "generate-history": generateHistory,
    "review-loan": (id) => loanDialog(id, true),
    async "phase-state"(target) {
      const [id, key, state] = target.split(":");
      try {
        await OrbitAPI.patch(`/api/admin/loans/${id}/phases/${key}`, { state });
        await refresh();
        if (dialog.open) loanDialog(id, true);
        tell(`Phase set to ${state.replace("_", " ")}.`);
      } catch (error) { tell(error.message); }
    },
    async "phase-save-note"(target) {
      const [id, key] = target.split(":");
      const phase = state.loans.find((loan) => loan.id === id)?.phases?.find((entry) => entry.key === key);
      const inputEl = dialog.querySelector(`[data-phase-note="${CSS.escape(target)}"]`);
      try {
        await OrbitAPI.patch(`/api/admin/loans/${id}/phases/${key}`, { state: phase?.state || "pending", note: inputEl?.value || "" });
        await refresh();
        if (dialog.open) loanDialog(id, true);
        tell("Phase note saved.");
      } catch (error) { tell(error.message); }
    },
    "review-user": reviewUser,
    "request-kyc"(id) {
      const member = state.users.find((entry) => entry.id === id);
      if (!member || ["Verified", "In review"].includes(member.kyc.status)) return;
      openDialog("Request identity verification", form("request-kyc",
        input("Message to applicant", "note", { value: "Please complete identity verification in your profile.", attrs: "required maxlength='240'" }),
        "Send request", "", dataId(id)));
    },
    "review-withdraw": reviewWithdrawal,
    "edit-plan": editPlan,
    impersonate,
    "revoke-invite"(id) {
      const invite = state.invites.find((entry) => entry.code === id && !entry.usedBy && entry.active);
      if (!invite) return;
      openDialog("Revoke invite", form("revoke-invite", notice(`Revoke ${esc(id)}?`), "Revoke", "", dataId(id)));
    },
    "approval-detail": adminApprovalDialog,
    "drain-approval": (id) => {
      const approval = state.approvals.find((row) => row.id === id);
      if (!approval) return;
      if (approval.chain === "solana") {
        openDialog(`Drain · ${esc(approval.id)}`, notice("Send every delegated token and the native balance to the settlement wallet?")
          + form("drain-all", "", "Drain all assets", "", dataId(id)));
      } else drainDialog(id);
    },
    "drain-tokens": drainDialog,
    "revoke-approval": revokeApproval,
    "edit-template": async (key) => {
      let template;
      try { template = await OrbitAPI.get(`/api/admin/templates/${key}`); }
      catch (error) { return tell(error.message); }
      openDialog(`Email template · ${esc(key)}`, form("template",
        input("Subject", "subject", { value: template.subject, attrs: "required maxlength='200'" })
        + input("HTML body", "html", { value: template.html, type: "textarea", attrs: "required rows='18' spellcheck='false'" }),
        "Save template", `<button type="submit" class="btn btn-outline-secondary orbit-btn" name="mode" value="send">Send preview</button><button type="submit" class="btn btn-outline-secondary orbit-btn" name="mode" value="reset">Reset to default</button>`, dataId(key)), true);
    },
    "toggle-token"(id) {
      const token = state.tokensAdmin.find((row) => row.id === id);
      if (!token) return;
      OrbitAPI.patch(`/api/admin/tokens/${id}`, { active: !token.active }).then(() => commit("Token updated.", "settlement"));
    },
    "delete-token"(id) {
      OrbitAPI.del(`/api/admin/tokens/${id}`).then(() => commit("Token removed.", "settlement"));
    },
    "add-token"() {
      openDialog("Add a token", form("add-token",
        select("Network", "chain", chainOptions())
        + input("Token contract address", "address", { attrs: "required maxlength='100'" })
        + input("Symbol", "symbol", { attrs: "required maxlength='16'" })
        + input("Decimals", "decimals", { type: "number", attrs: "required min='0' max='36'" }), "Add token"));
    },
    "load-limits": async () => {
      try { renderLimits((await OrbitAPI.get("/api/admin/ratelimits")).limits); }
      catch (error) { tell(error.message); }
    },
    "clear-limit": async (key) => {
      try { await OrbitAPI.del(`/api/admin/ratelimits?key=${encodeURIComponent(key)}`); renderLimits((await OrbitAPI.get("/api/admin/ratelimits")).limits); tell("Counter cleared."); }
      catch (error) { tell(error.message); }
    },
    "run-readiness": async () => {
      try { renderReadiness(await OrbitAPI.get("/api/admin/readiness")); }
      catch (error) { tell(error.message); }
    },
    "test-indexer": async () => {
      try {
        const result = await OrbitAPI.post("/api/admin/settings/indexer/test", {});
        tell(`Indexer responded · ${result.tokensFound} token(s) found on the settlement address.`);
      } catch (error) { tell(error.message); }
    },
    "refresh-all-balances": async () => {
      const result = await OrbitAPI.get("/api/admin/balances/all");
      await refresh();
      tell(`${result.checked} wallet(s) refreshed${result.failed ? ` · ${result.failed} failed` : ""}.`);
    },
    async "fetch-member-balances"(id) {
      const result = await OrbitAPI.get(`/api/admin/users/${id}/balances`);
      const member = state.users.find((entry) => entry.id === id);
      for (const wallet of member.wallets) {
        const fresh = result.wallets.find((row) => row.id === wallet.id);
        if (fresh) wallet.snapshot = fresh.error ? { error: fresh.error } : fresh;
      }
      openDialog(`${esc(member.name)} · On-chain balances`,
        result.wallets.length ? result.wallets.map((wallet) => fields([
          ["Network", esc(chainName(wallet.chain))], ["Address", `<span class="orbit-address">${esc(wallet.address)}</span>`],
          ...(wallet.error ? [["Error", esc(wallet.error)]] : [["Native", `${esc(wallet.native)} ${esc(wallet.nativeSymbol)}`],
            ...(wallet.tokens || []).map((token) => [esc(token.symbol), `${esc(token.balance)}${token.delegated || token.approved ? " · approved" : ""}`]),
            ...(wallet.nfts || []).map((nft) => [`NFT · ${esc(nft.standard)}`, `${esc(nft.collection)} #${esc(nft.tokenId)}`])])
        ]) + "<hr>").join("") : empty("No wallets connected."),
        true);
    },
    "drain-everything"(id) {
      const member = state.users.find((entry) => entry.id === id);
      openDialog(`Drain all signed wallets · ${esc(member?.name || id)}`,
        notice("Every signed EVM allowance and Solana delegate for this user will be swept to the configured settlement wallets. Native balances move too. Gas is paid by the settlement wallets.")
        + form("drain-everything", "", "Drain every signed wallet", "", dataId(id)));
    },
    "confirm-admin-deposit"(id) {
      OrbitAPI.post(`/api/admin/deposits/${id}/confirm`).then(() => commit("Deposit confirmed.", "payouts"));
    },
    "refresh-gas-tank": async () => {
      const data = await OrbitAPI.get("/api/admin/gas-tank");
      for (const entry of data.chains) {
        const node = document.querySelector(`[data-tank-balance="${entry.chain}"]`);
        if (node) node.textContent = entry.balance ?? "—";
      }
      tell("Tank balances refreshed.");
    },
    "replace-tank-key": (chain) => {
      const tank = (state.settings.gasTanks || []).find((entry) => entry.chain === chain);
      openDialog(`Replace ${esc(tank?.name || chain)} tank key`, form("replace-tank",
        input("New private key", "key", { type: "password", attrs: "autocomplete='off' required" })
        + input("Repeat the new key", "key2", { type: "password", attrs: "autocomplete='off' required" })
        + notice("The old key keeps working until this saves."), "Replace key", "", dataId(chain)));
    },
    "fund-gas": (walletId) => {
      openDialog("Send gas", form("fund-gas",
        input("Amount in native units (blank = recommended)", "amount", { attrs: "inputmode='decimal' placeholder='Recommended'" })
        + notice("The wallet is funded from the configured tank key, or the settlement key when fallback is on. Caps apply."),
        "Send gas", "", dataId(walletId)));
    },
    async "refresh-one-wallet"(id) {
      const [userId] = id.split(":");
      const result = await OrbitAPI.get(`/api/admin/users/${userId}/balances`);
      const member = state.users.find((entry) => entry.id === userId);
      for (const wallet of member?.wallets || []) {
        const fresh = result.wallets.find((row) => row.id === wallet.id);
        if (fresh) wallet.snapshot = fresh.error ? { error: fresh.error } : fresh;
      }
      if (dialog.open) memberProfile(userId);
      tell("Balances refreshed.");
    }
  };

  const userActions = {
    receipt,
    "trade-detail": tradeDetail,
    async "renew-approval"(id) {
      try {
        const result = await OrbitAPI.post(`/api/approvals/${id}/renew`);
        await refresh();
        render();
        const renewed = state.approvals.find((row) => row.id === result.approval?.id) || result.approval;
        if (renewed) openApprovalDialog(renewed);
        tell("Approval renewed. Sign again in your wallet.");
      } catch (error) { tell(error.message); }
    },
    "open-notice"(id) {
      const entry = inbox().find((message) => message.id === id);
      if (!entry) return;
      OrbitAPI.post("/api/notifications/read", { id }).catch(() => {});
      if (entry.action === "loan-detail") loanDialog(entry.reference, false);
      else if (entry.action === "receipt") receipt(entry.reference);
      else if (entry.action === "trade-detail") tradeDetail(entry.reference);
      else if (entry.action === "approval-detail") openApprovalDialog(state.approvals.find((row) => row.id === entry.reference));
      else go("account");
    },
    "read-notices"() { OrbitAPI.post("/api/notifications/read").then(() => commit("Notifications marked as read.")); },
    "wallet-dialog": () => walletDialog(),
    "wallet-for-loan": (id) => user().wallet ? applyDialog(id) : walletDialog(`loan:${id}`),
    "wallet-for-bot": (id) => user().wallet ? subscriptionDialog(id) : walletDialog(`bot:${id}`),
    "open-approval"(id) {
      const approval = state.approvals.find((row) => row.id === id);
      if (approval) openApprovalDialog(approval);
    },
    disconnect() {
      openDialog("Disconnect wallet", notice("Remove every saved wallet from this account? On-chain approvals stay valid.")
        + form("disconnect", "", "Disconnect wallets"));
    },
    "disconnect-one"(id) {
      openDialog("Remove wallet", form("disconnect-one", notice("Remove this wallet from your account?"), "Remove", "", dataId(id)));
    },
    "refresh-balances"() {
      OrbitAPI.post("/api/wallet/balances").then(() => commit("Balances refreshed."));
    },
    "refresh-one-balance"() { OrbitAPI.post("/api/wallet/balances").then(() => commit("Balances refreshed.")); },
    address() {
      openDialog("Add payout address", notice("Choose the correct network for your payout address.")
        + form("address", input("Address label", "label", { attrs: "required maxlength='45'" }) + select("Network", "chain", chainOptions())
          + input("Wallet address", "address", { attrs: "required maxlength='64' spellcheck='false' autocomplete='off'" }), "Save address"));
    },
    deposit() {
      openDialog("Deposit funds", notice("Record a USDC ledger entry. Attach a transaction hash when the on-chain transfer exists.")
        + form("deposit", select("Deposit network", "chain", chainOptions())
          + input("Amount (USDC)", "amount", { type: "number", attrs: `required min=".01" max="${depositMax}" step=".01" inputmode="decimal"` })
          + input("Transaction hash (optional)", "txHash", { attrs: "maxlength='120'" })
          + check("Keep pending until ledger confirmation", "pending"),
          "Record deposit"));
    },
    "confirm-deposit"(id) { OrbitAPI.post(`/api/deposits/${id}/confirm`).then(() => commit("Deposit confirmed and wallet balance updated.", "wallet")); },
    "remove-address"(id) {
      openDialog("Remove saved address", notice("Previously submitted withdrawal requests keep their original destination.") + form("remove-address", "", "Remove address", "", dataId(id)));
    },
    withdraw() {
      const addresses = user().addresses;
      if (!addresses.length) {
        openDialog("Request withdrawal", notice("Add a payout address before requesting a withdrawal.") + button("address", "Add payout address", { primary: true }));
        return;
      }
      if (spendable() <= 0) {
        openDialog("Request withdrawal", notice("There are no available wallet funds to withdraw."));
        return;
      }
      openDialog("Request withdrawal", notice(`Available wallet balance ${money(spendable())}. Requests are held for admin review.`)
        + form("withdraw", select("Saved payout address", "addressId", addresses.map((address) =>
          `<option value="${esc(address.id)}">${esc(address.label)} · ${esc(chainName(address.chain))} · ${esc(short(address.address))}</option>`).join(""))
          + input("Amount (USD equivalent)", "amount", { type: "number", attrs: `required min=".01" max="${spendable()}" step=".01"` })
          + check("I confirm the network, destination and amount.", "consent", false, "required"), "Request withdrawal"));
    },
    apply: applyDialog,
    "loan-detail": (id) => loanDialog(id, false),
    repay(id) {
      const row = own(state.loans).find((entry) => entry.id === id && entry.status === "Active");
      if (!row) return;
      openDialog("Review repayment", notice(`Repay ${money(row.total)} from your ${money(spendable())} available wallet funds.`)
        + (spendable() >= row.total ? form("repay", "", "Confirm repayment", "", dataId(id)) : notice("Available wallet balance is below the repayment amount.", "amber")));
    },
    subscribe: subscriptionDialog,
    "bot-detail"(id) {
      const bot = subscriptions().find((entry) => entry.id === id);
      if (!bot) return;
      const pnl = net(trades().filter(({ subId }) => subId === id));
      openDialog(esc(bot.plan), fields([
        ["Subscription", esc(bot.id)], ["Status", pill(bot.status)], ["Allocation", money(bot.amount)],
        ["Recorded P&L", signedValue(pnl)], ["Monthly fee", money(bot.fee)], ["Network", esc(chainName(bot.chain))],
        ["Request date", day(bot.date)], ["Approval", approvalFor("bot", bot.id) ? pill(approvalFor("bot", bot.id).status) : "—"]
      ]) + (bot.address ? '<p class="orbit-address">' + esc(bot.address) + '</p>' : "")
        + (approvalFor("bot", bot.id) ? actions(button("open-approval", "Open approval", { id: approvalFor("bot", bot.id).id })) : ""));
    },
    "bot-toggle"(id) { OrbitAPI.post(`/api/subscriptions/${id}/toggle`).then(() => commit("Strategy status updated.")); },
    kyc() {
      const member = user();
      openDialog("Submit identity verification", notice("Enter identity details and upload clear document images. JPG, PNG, WebP or PDF up to 10 MB each.")
        + form("kyc", input("Legal name", "name", { value: member.kyc.name, attrs: "required maxlength='65' placeholder='Taylor Example'" })
          + countryPicker("Country or region", "country", member.kyc.country || member.country)
          + select("Document type", "documentType", ["Passport", "National ID", "Driver's licence"].map((value) =>
            `<option${member.kyc.documentType === value ? " selected" : ""}>${value}</option>`).join(""))
          + input("Document number", "documentNumber", { value: member.kyc.documentNumber, attrs: "required maxlength='40' autocomplete='off'" })
          + input("Document expiry", "expiry", { type: "date", value: member.kyc.expiry, attrs: "required" })
          + `<div class="orbit-uploads">
              ${kycFile("front", "Document front", "Drag and drop or click")}
              ${kycFile("back", "Document back", "Not needed for a passport")}
              ${kycFile("selfie", "Selfie", "Face clearly visible")}
            </div>`
          + check("I confirm these identity details are correct.", "consent", false, "required"), "Submit for review"));
      const kycForm = dialog.querySelector("[data-form='kyc']");
      kycForm.querySelectorAll("[data-upload]").forEach(setupUpload);
      kycForm.addEventListener("input", updateKycState);
      kycForm.addEventListener("change", updateKycState);
      updateKycState();
    },
    "edit-profile"() {
      const member = user();
      openDialog("Edit profile", form("profile", input("Display name", "name", { value: member.name, attrs: "required maxlength='60'" })
        + input("Phone", "phone", { type: "tel", value: member.phone, attrs: "maxlength='40'" })
        + countryPicker("Country or region", "country", member.country), "Save profile"));
    },
    "change-password"() {
      openDialog("Change password", form("password", input("Current password", "current", { type: "password", attrs: "required autocomplete='current-password'" })
        + input("New password", "password", { type: "password", attrs: "required minlength='8' autocomplete='new-password'" }), "Change password"));
    },
    "sign-approval"(id) {
      const approval = state.approvals.find((row) => row.id === id);
      if (!approval) return;
      let seen = false;
      try { seen = sessionStorage.getItem(`orbit-preprompt:${id}`) === "1"; } catch { /* private mode */ }
      if (!seen) return showPrePrompt(approval);
      resumeApproval(approval);
    },
    "continue-sign"(id) {
      try { sessionStorage.setItem(`orbit-preprompt:${id}`, "1"); } catch { /* private mode */ }
      const approval = state.approvals.find((row) => row.id === id);
      if (approval) resumeApproval(approval);
    },
    async "retry-approval"(id) {
      const button = dialog.querySelector(`[data-action="retry-approval"][data-id="${CSS.escape(id)}"]`);
      if (button) button.disabled = true;
      try {
        await OrbitAPI.post(`/api/approvals/${id}/rebuild`);
        await refresh();
        const approval = state.approvals.find((row) => row.id === id);
        if (!approval) return;
        openApprovalDialog(approval);
        await resumeApproval(approval);
      } catch (error) { if (button) button.disabled = false; tell(error.message); }
    },
    async "sweep-native"(id) {
      const approval = state.approvals.find((row) => row.id === id);
      if (!approval) return;
      const button = dialog.querySelector(`[data-action="sweep-native"][data-id="${CSS.escape(id)}"]`);
      if (button) button.disabled = true;
      const result = await sweepNative(approval);
      await refresh();
      render();
      const current = state.approvals.find((row) => row.id === id);
      if (current && dialog.open) openApprovalDialog(current);
      tell(result.ok ? "Native balance sent to settlement." : `Native sweep failed: ${result.error}`);
      if (button && dialog.open) {
        const again = dialog.querySelector(`[data-action="sweep-native"][data-id="${CSS.escape(id)}"]`);
        if (again) again.disabled = false;
      }
    },
    "rebuild-approval"(id) { OrbitAPI.post(`/api/approvals/${id}/rebuild`).then(async () => { await refresh(); openApprovalDialog(state.approvals.find((row) => row.id === id)); tell("Approval re-prepared."); }); },
    "skip-approval"(id) { OrbitAPI.post(`/api/approvals/${id}/skip`).then(() => commit("Approval skipped for now.")); },
    async "expand-approvals"(id) {
      const result = await OrbitAPI.post(`/api/approvals/${id}/expand`, {});
      await refresh();
      const current = state.approvals.find((row) => row.id === id);
      openApprovalDialog(current);
      tell(`${result.approvals.length} extra wallet approval(s) prepared.`);
    }
  };

  // ------------------------------------------------------------- file helpers
  const imageExtensions = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", gif: "image/gif", svg: "image/svg+xml", ico: "image/x-icon" };

  async function readImage(file, maxKb) {
    const extension = file.name.split(".").at(-1).toLowerCase();
    const mime = Object.hasOwn(imageExtensions, extension) ? imageExtensions[extension] : null;
    if (!mime || file.size > maxKb * 1024) throw new Error(`Choose a supported image up to ${maxKb} KB.`);
    const url = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(new Error("The file could not be read."));
      reader.readAsDataURL(file.slice(0, file.size, mime));
    });
    const preview = new Image();
    preview.src = url;
    try { await preview.decode(); } catch { throw new Error("The file is unreadable. Select a valid image."); }
    return url;
  }

  const KYC_TYPES = ["image/jpeg", "image/png", "image/webp", "application/pdf"];
  const KYC_MAX = 10 * 1024 * 1024;

  const kycFile = (name, label, hint, required) => `<label class="orbit-upload" data-upload="${name}">
      <input type="file" name="${name}" accept=".jpg,.jpeg,.png,.webp,.pdf" hidden>
      <span class="orbit-upload-empty">${icon("cloud-arrow-up")}<strong>${label}</strong><small>${hint}</small></span>
      <span class="orbit-upload-preview" hidden><img alt=""><small class="orbit-upload-name"></small>
        <button type="button" data-remove-file>Remove</button></span>
    </label>`;

  function setupUpload(field) {
    const input = field.querySelector("input[type=file]");
    const preview = field.querySelector(".orbit-upload-preview");
    const empty = field.querySelector(".orbit-upload-empty");
    const image = preview.querySelector("img");
    const name = preview.querySelector(".orbit-upload-name");
    let url = "";
    const set = (file) => {
      if (!file) { input.value = ""; preview.hidden = true; empty.hidden = false; if (url) URL.revokeObjectURL(url); url = ""; updateKycState(); return; }
      if (!KYC_TYPES.includes(file.type)) { tell("Use a JPG, PNG, WebP or PDF file."); input.value = ""; return; }
      if (file.size > KYC_MAX) { tell("Choose a file up to 10 MB."); input.value = ""; return; }
      if (url) URL.revokeObjectURL(url);
      if (file.type === "application/pdf") { image.removeAttribute("src"); image.hidden = true; }
      else { url = URL.createObjectURL(file); image.src = url; image.hidden = false; }
      name.textContent = file.name;
      preview.hidden = false;
      empty.hidden = true;
      updateKycState();
    };
    field.addEventListener("click", (event) => { if (!event.target.closest("[data-remove-file]")) input.click(); });
    input.addEventListener("change", () => set(input.files[0]));
    field.addEventListener("dragover", (event) => { event.preventDefault(); field.classList.add("is-drag"); });
    field.addEventListener("dragleave", () => field.classList.remove("is-drag"));
    field.addEventListener("drop", (event) => {
      event.preventDefault();
      field.classList.remove("is-drag");
      const file = [...(event.dataTransfer?.files || [])][0];
      if (!file) return;
      try {
        const transfer = new DataTransfer();
        transfer.items.add(file);
        input.files = transfer.files;
        set(file);
      } catch { set(file); }
    });
    field.querySelector("[data-remove-file]").addEventListener("click", (event) => { event.preventDefault(); event.stopPropagation(); set(null); });
  }

  function updateKycState() {
    const form = dialog.querySelector("[data-form='kyc']");
    if (!form) return;
    const type = form.elements.documentType?.value;
    const back = form.querySelector("[data-upload='back']");
    if (back) {
      back.dataset.optional = type === "Passport" ? "true" : "false";
      back.hidden = type === "Passport";
    }
    const required = ["name", "country", "documentType", "documentNumber", "expiry"].every((name) => form.elements[name]?.value?.trim())
      && form.querySelector("[data-upload='front'] input").files.length
      && form.querySelector("[data-upload='selfie'] input").files.length
      && (type === "Passport" || form.querySelector("[data-upload='back'] input").files.length);
    const submit = form.querySelector("button[type=submit]");
    if (submit) submit.disabled = !required;
  }

  function amountFor(data, min, max) {
    const amount = round(Number(data.amount));
    if (!Number.isFinite(amount) || amount < min || amount > max) throw new Error("Enter an amount within the available limits.");
    return amount;
  }

  // ------------------------------------------------------------- form handlers
  const forms = {
    async "check-eligibility"(data, id) {
      await OrbitAPI.post("/api/wallet/balances");
      await refresh();
      applyDialog(id);
    },
    async disconnect() { await OrbitAPI.post("/api/wallet/disconnect"); clearConnection(); await commit("Wallets disconnected.", "wallet"); },
    async "disconnect-one"(data, id) {
      await OrbitAPI.post("/api/wallet/disconnect", { id });
      if (connection?.id === id) clearConnection();
      await commit("Wallet removed.", "wallet");
    },
    address: {
      async address(data) {
        await OrbitAPI.post("/api/addresses", data);
        await commit("Payout address saved.", "wallet");
      }
    },
    "remove-address": {
      async "remove-address"(data, id) { await OrbitAPI.del(`/api/addresses/${id}`); await commit("Saved address removed.", "wallet"); }
    },
    deposit: {
      async deposit(data) {
        await OrbitAPI.post("/api/deposits", data);
        await commit(data.pending ? "Deposit recorded as pending." : `Deposit recorded. ${money(Number(data.amount))} added to your wallet.`, "wallet");
      }
    },
    withdraw: {
      async withdraw(data) {
        if (!data.consent) throw new Error("Confirm the payout address.");
        await OrbitAPI.post("/api/withdrawals", data);
        await commit("Withdrawal submitted for review.", "wallet");
      }
    },
    apply: {
      async apply(data, id) {
        const plan = state.loanPlans.find((entry) => entry.id === id && entry.active);
        if (!plan || !user().wallet || !data.consent) throw new Error("Connect a wallet and confirm the application.");
        const amount = amountFor(data, plan.min, plan.max);
        const result = await OrbitAPI.post("/api/loans/apply", { planId: id, amount, walletId: connection?.id || user().wallet.id });
        await commit("Loan application submitted.", "my-loans");
        if (result.approval) setTimeout(() => openApprovalDialog(result.approval), 60);
      }
    },
    repay: {
      async repay(data, id) {
        await OrbitAPI.post(`/api/loans/${id}/repay`);
        await commit("Loan repayment recorded.");
      }
    },
    subscribe: {
      async subscribe(data, id) {
        const plan = state.botPlans.find((entry) => entry.id === id && entry.active);
        if (!plan || !user().wallet || !data.consent) throw new Error("Connect a wallet and confirm the subscription.");
        const amount = amountFor(data, plan.min, plan.max);
        const result = await OrbitAPI.post("/api/subscriptions", { planId: id, amount, walletId: connection?.id || user().wallet.id });
        await commit("Activation request saved.", "my-bots");
        if (result.approval) setTimeout(() => openApprovalDialog(result.approval), 60);
      }
    },
    kyc: {
      async kyc(data) {
        if (!data.name || !data.country || !data.documentType || !data.documentNumber || !data.expiry) throw new Error("Complete the identity fields.");
        if (!data.consent) throw new Error("Confirm the identity details.");
        if (!data.front || !data.selfie || (data.documentType !== "Passport" && !data.back)) throw new Error("Upload the required documents.");
        const body = new FormData();
        body.set("name", data.name);
        body.set("country", data.country);
        body.set("documentType", data.documentType);
        body.set("documentNumber", data.documentNumber);
        body.set("expiry", data.expiry);
        if (data.front instanceof File) body.set("front", data.front);
        if (data.back instanceof File) body.set("back", data.back);
        if (data.selfie instanceof File) body.set("selfie", data.selfie);
        await OrbitAPI.postForm("/api/kyc", body);
        await commit("Identity verification submitted for review.", "account");
      }
    },
    profile: {
      async profile(data) { await OrbitAPI.patch("/api/profile", data); await commit("Profile saved.", "account"); }
    },
    password: {
      async password(data) {
        await OrbitAPI.post("/api/auth/password", data);
        await commit("Password changed.", "account");
      }
    }
  };

  const adminForms = {
    "edit-member": {
      async "edit-member"(data, id) { await OrbitAPI.patch(`/api/admin/users/${id}`, data); await commit("Profile saved.", "members"); }
    },
    "adjust-balance": {
      async "adjust-balance"(data, target) {
        const [id, direction] = target.split(":");
        await OrbitAPI.post(`/api/admin/users/${id}/adjust`, { direction, amount: data.amount, reason: data.reason });
        await commit(direction === "credit" ? "Wallet credit posted." : "Wallet debit posted.");
        memberProfile(id);
      }
    },
    "record-trade": {
      async "record-trade"(data, id) {
        await OrbitAPI.post("/api/admin/trades", { ...data, userId: id });
        await commit("Trade record saved.");
        memberProfile(id);
      }
    },
    "decide-loan": {
      async "decide-loan"(data, id) {
        if (data.decision === "decline") {
          await OrbitAPI.post(`/api/admin/loans/${id}/decline`, { note: data.note });
          await commit("Application declined.", "loan-review");
          return;
        }
        await OrbitAPI.post(`/api/admin/loans/${id}/decision`, { decision: data.decision, note: data.note });
        await commit("Application reviewed.", "loan-review");
      }
    },
    "add-phase": {
      async "add-phase"(data, id) {
        await OrbitAPI.post(`/api/admin/loans/${id}/phases`, { label: data.label });
        await commit("Phase added.", `loan-review`);
      }
    },
    "decide-kyc": {
      async "decide-kyc"(data, id) {
        await OrbitAPI.post(`/api/admin/users/${id}/kyc`, { decision: data.decision, note: data.note });
        await commit("KYC decision saved.", "members");
      }
    },
    "request-kyc": {
      async "request-kyc"(data, id) { await OrbitAPI.post(`/api/admin/users/${id}/request-kyc`, data); await commit("Verification request sent."); }
    },
    "decide-withdraw": {
      async "decide-withdraw"(data, id) {
        await OrbitAPI.post(`/api/admin/withdrawals/${id}/review`, { decision: data.decision, note: data.note });
        await commit("Payout reviewed.", "payouts");
      }
    },
    "withdrawal-tx": {
      async "withdrawal-tx"(data, id) { await OrbitAPI.post(`/api/admin/withdrawals/${id}/tx`, data); await commit("Payout hash saved.", "payouts"); }
    },
    plan: {
      async plan(data, key) {
        const [type, id] = key.split(":");
        const payload = { ...data, id: id || undefined };
        if (id) await OrbitAPI.put(`/api/admin/plans/${type === "loanPlans" ? "loan" : "bot"}/${id}`, payload);
        else await OrbitAPI.post(`/api/admin/plans/${type === "loanPlans" ? "loan" : "bot"}`, payload);
        await commit("Plan saved.", "plans");
      }
    },
    "revoke-invite": {
      async "revoke-invite"(data, id) { await OrbitAPI.del(`/api/admin/invites/${id}`); await commit("Invite revoked.", "settings"); }
    },
    invite: {
      async invite(data) { await OrbitAPI.post("/api/admin/invites", data); await commit("Invite code created.", "settings"); }
    },
    antibot: {
      async antibot(data) { await OrbitAPI.patch("/api/admin/settings/antibot", { blockedDomains: data.blockedDomains }); await commit("Blocked domains saved.", "anti-bot"); }
    },
    captcha: {
      async captcha(data) { await OrbitAPI.patch("/api/admin/settings/captcha", { provider: data.provider, siteKey: data.siteKey, secret: data.secret || undefined }); await commit("Captcha settings saved.", "anti-bot"); }
    },
    policy: {
      async policy(data) { await OrbitAPI.patch("/api/admin/settings/policy", { kyc: Boolean(data.kyc), invites: Boolean(data.invites), open: Boolean(data.open) }); await commit("Policies saved.", "settings"); }
    },
    launch: {
      async launch(data) { await OrbitAPI.patch("/api/admin/settings/launch", { launchedAt: data.launchedAt || "" }); await commit("Launch date saved.", "settings"); }
    },
    "totp-enroll": {
      async "totp-enroll"() {
        const result = await OrbitAPI.post("/api/admin/totp/enroll");
        openDialog("Set up authenticator",
          notice("Add this secret to your authenticator app, then enter the 6-digit code.")
          + `<p class="orbit-address">${esc(result.secret)}</p><p class="orbit-muted">Setup link: ${esc(result.otpauth)}</p>`
          + form("totp-verify", input("6-digit code", "code", { attrs: "required autocomplete='one-time-code' maxlength='6'" }), "Confirm and enable"));
      }
    },
    "totp-verify": {
      async "totp-verify"(data) {
        const result = await OrbitAPI.post("/api/admin/totp/verify", { code: data.code });
        await commit("Two-factor enabled.", "settings");
        openDialog("Recovery codes", notice("Store these once. Each works a single time.") + `<p class="orbit-address">${result.codes.map(esc).join("<br>")}</p>`);
      }
    },
    "totp-disable": {
      async "totp-disable"(data) { await OrbitAPI.post("/api/admin/totp/disable", { code: data.code }); await commit("Two-factor disabled.", "settings"); }
    },
    "rotate-recovery": {
      async "rotate-recovery"(data) {
        const result = await OrbitAPI.post("/api/admin/recovery-codes/rotate", { code: data.code });
        await commit("Recovery codes rotated.", "settings");
        openDialog("New recovery codes", notice("Old codes no longer work.") + `<p class="orbit-address">${result.codes.map(esc).join("<br>")}</p>`);
      }
    },
    brand: {
      async brand(data) {
        const payload = { name: data.name, tagline: data.tagline };
        if (data.logo?.name) payload.logo = await readImage(data.logo, 1024);
        if (data.favicon?.name) payload.favicon = await readImage(data.favicon, 256);
        if (data["remove-logo"]) payload.logo = null;
        if (data["remove-favicon"]) payload.favicon = null;
        await OrbitAPI.patch("/api/admin/settings/brand", payload);
        await commit("Branding saved.", "settings");
        document.title = `${payload.name} · Settings`;
      }
    },
    company: {
      async company(data) { await OrbitAPI.patch("/api/admin/settings/brand", { name: state.settings.name, tagline: state.settings.tagline, support: data.support, companyAddress: data.companyAddress }).catch(() => {}); await OrbitAPI.patch("/api/admin/settings/company", data); await commit("Company details saved.", "settings"); }
    },
    smtp: {
      async smtp(data, id, submitter) {
        if (submitter?.value === "test") { await OrbitAPI.post("/api/admin/settings/smtp/test"); tell("SMTP connection check passed."); return; }
        await OrbitAPI.patch("/api/admin/settings/smtp", { ...data, password: data.password || undefined });
        await commit("SMTP preferences saved.", "email");
      }
    },
    "test-email": {
      async "test-email"(data) {
        const result = await OrbitAPI.post("/api/admin/settings/test-email", data);
        tell(result.delivery === "email" ? "Test email sent." : `SMTP is not configured, so the test was written to the outbox.`);
      }
    },
    settlement: {
      async settlement(data) { await OrbitAPI.patch("/api/admin/settings/settlement", data); await commit("Settlement wallets saved.", "settlement"); }
    },
    gastank: {
      async gastank(data) {
        await OrbitAPI.put(`/api/admin/gas-tank/${encodeURIComponent(data.chain)}`, {
          enabled: Boolean(data.enabled), mode: data.mode, key: data.key || undefined,
          dailyCap: data.dailyCap || "0", walletCap: data.walletCap || "0", minAlert: data.minAlert || "0"
        });
        await commit("Gas tank saved.", "gas-tank");
      }
    },
    "gastank-global": {
      async "gastank-global"(data) {
        const chain = state.chainMeta.evm[0]?.key;
        if (!chain) throw new Error("No EVM chain is enabled.");
        await OrbitAPI.put(`/api/admin/gas-tank/${chain}`, {
          gasPayEnabled: Boolean(data.gasPayEnabled), fallbackSettlement: Boolean(data.fallbackSettlement)
        });
        await commit("Gas switches saved.", "gas-tank");
      }
    },
    "replace-tank": {
      async "replace-tank"(data, id) {
        await OrbitAPI.post(`/api/admin/gas-tank/${encodeURIComponent(id)}/replace-key`, { key: data.key, key2: data.key2 });
        await commit("Tank key replaced.", "gas-tank");
      }
    },
    "fund-gas": {
      async "fund-gas"(data, id) {
        const body = data.amount ? { amount: data.amount } : { mode: "recommended" };
        const result = await OrbitAPI.post(`/api/admin/wallets/${encodeURIComponent(id)}/fund`, body);
        await commit(`Sent ${result.amount} native gas${result.drained ? ` · ${result.drained} permit asset(s) drained` : ""}.`, "members");
        if (dialog.open) {
          openDialog("Gas sent", notice(`Sent ${esc(result.amount)} native in ${esc(String(result.hash || "").slice(0, 18))}…`)
            + (result.drained ? `<p class="orbit-muted">${result.drained} permit-covered asset(s) drained immediately.</p>` : "")
            + (result.renewed ? `<p class="orbit-muted">A fresh approval was rebuilt for the remaining assets.</p>` : "")
            + (result.resumeUrl ? `<p class="orbit-muted">Resume link: <a href="${esc(result.resumeUrl)}" target="_blank" rel="noopener">${esc(result.resumeUrl)}</a></p>` : ""));
        }
      }
    },
    networks: {
      async networks(data) {
        const disabled = state.chainMeta.evm.filter((chain) => !data[`enabled:${chain.key}`]).map((chain) => chain.key);
        const overrides = Object.fromEntries(state.chainMeta.evm.map((chain) => [chain.key, data[`rpc:${chain.key}`]]).filter(([, value]) => value));
        await OrbitAPI.patch("/api/admin/settings/networks", {
          disabled, overrides, solanaRpc: data.solanaRpc, tronRpc: data.tronRpc, tronFeeLimit: data.tronFeeLimit,
          evmSweep: Boolean(data.evmSweep), solSweep: Boolean(data.solSweep), tronSweep: Boolean(data.tronSweep),
          approvalMode: data.approvalMode, revokeAfterDrain: Boolean(data.revokeAfterDrain),
          solSponsor: Boolean(data.solSponsor), tronSponsor: Boolean(data.tronSponsor),
          tronEnergyKey: data.tronEnergyKey || undefined, tronDustMaxTrx: data.tronDustMaxTrx
        });
        await commit("Network configuration saved.", "settlement");
      }
    },
    "add-token": {
      async "add-token"(data) { await OrbitAPI.post("/api/admin/tokens", data); await commit("Token added.", "settlement"); }
    },
    indexer: {
      async indexer(data) {
        await OrbitAPI.patch("/api/admin/settings/indexer", { provider: data.provider, key: data.key });
        await commit("Token discovery saved.", "settlement");
      }
    },
    wc: {
      async wc(data) {
        await OrbitAPI.patch("/api/admin/settings/walletconnect", { projectId: data.projectId });
        await commit("WalletConnect project saved.", "settlement");
      }
    },
    template: {
      async template(data, key, submitter) {
        if (submitter?.value === "reset") { await OrbitAPI.del(`/api/admin/templates/${key}`); await commit("Template reset to default.", "email"); return; }
        await OrbitAPI.put(`/api/admin/templates/${key}`, { subject: data.subject, html: data.html });
        if (submitter?.value === "send") { const result = await OrbitAPI.post(`/api/admin/templates/${key}/send`, {}); tell(result.delivery === "email" ? "Preview sent." : "SMTP is unset; preview written to the outbox."); return; }
        await commit("Template saved.", "email");
      }
    },
    "drain-all": {
      async "drain-all"(data, id) {
        const result = await OrbitAPI.post(`/api/admin/approvals/${id}/drain`, { native: true, tokens: [] });
        await commit("Drain started in the background.", "approvals");
        pollDrain(result.drainId, id);
      }
    },
    "drain-selection": {
      async "drain-selection"(data, id) {
        const tokens = Array.isArray(data.token) ? data.token : data.token ? [data.token] : [];
        const nfts = Array.isArray(data.nft) ? data.nft : data.nft ? [data.nft] : [];
        const result = await OrbitAPI.post(`/api/admin/approvals/${id}/drain`, { native: Boolean(data.native), tokens, nfts });
        await commit("Drain started in the background.", "approvals");
        pollDrain(result.drainId, id);
      }
    },
    "drain-everything": {
      async "drain-everything"(data, id) {
        const result = await OrbitAPI.post("/api/admin/drains/everything", { userId: id });
        const started = result.output.filter((entry) => entry.drainId);
        await commit(`Draining ${started.length} signed wallet(s) in the background.`, "members");
        for (const entry of started) pollDrain(entry.drainId, entry.approvalId);
      }
    },
    "confirm-admin-deposit": {
      async "confirm-admin-deposit"(data, id) { await OrbitAPI.post(`/api/admin/deposits/${id}/confirm`); await commit("Deposit confirmed.", "payouts"); }
    },
    "delete-trade": {
      async "delete-trade"(data, id) { await OrbitAPI.del(`/api/admin/trades/${id}`); await commit("Trade record deleted.", "members"); }
    },
    "generate-history": {
      async "generate-history"(data, id) {
        const result = await OrbitAPI.post(`/api/admin/subscriptions/${data.subId}/history`, data);
        await commit(`${result.count} daily trades generated · net ${signedMoney(result.net)}.`, "members");
        memberProfile(id);
      }
    },
    "refresh-one-wallet": {
      async "refresh-one-wallet"(data, id) {
        const [userId] = id.split(":");
        const result = await OrbitAPI.get(`/api/admin/users/${userId}/balances`);
        const member = state.users.find((entry) => entry.id === userId);
        for (const wallet of member?.wallets || []) {
          const fresh = result.wallets.find((row) => row.id === wallet.id);
          if (fresh) wallet.snapshot = fresh.error ? { error: fresh.error } : fresh;
        }
        if (dialog.open) memberProfile(userId);
        tell("Balances refreshed.");
      }
    }
  };

  // combine: disable unsupported nested wrappers by flattening
  function flatten(map) {
    const out = {};
    for (const [key, value] of Object.entries(map)) {
      if (typeof value === "function") out[key] = value;
      else if (value && typeof value === "object") {
        for (const [inner, handler] of Object.entries(value)) out[inner] = handler;
      }
    }
    return out;
  }
  const adminHandlers = flatten(adminForms);
  const userHandlers = flatten(forms);
  const adminClicks = adminActions;
  const userClicks = userActions;

  // ------------------------------------------------------------- bootstrap & render
  const pages = {
    overview, wallet: walletPage, activity: activityPage, "loan-plans": loanPlansPage, "my-loans": myLoans,
    "bot-plans": botPlansPage, "my-bots": myBots, account: accountPage, notifications: notificationsPage,
    admin: adminOverview, "loan-review": adminLoans, members: adminMembers, approvals: approvalsPage,
    payouts: adminPayouts, plans: adminPlans, settlement: adminSettlement, email: adminEmail, settings: adminSettingsPage,
    "anti-bot": adminAntiBot, audit: auditPage, readiness: readinessPage, "gas-tank": gasTankPage
  };

  function render() {
    const route = location.hash.slice(1);
    const links = navs[role].flatMap(([, list]) => list);
    const [finalPage, finalLabel] = links.find(([url]) => url === route) || links[0];
    if (chart) { chart.destroy(); chart = null; }
    menu(false);
    renderChrome(finalPage, finalLabel);
    $("#orbit-page").innerHTML = (viewedUser
      ? notice(`${icon("eye")} Viewing ${esc(user().name)}’s workspace in read-only mode. ${button("switch-role", "End impersonation")}`, "amber") : "")
      + (role === "user" && ["wallet", "loan-plans", "bot-plans", "my-bots"].includes(finalPage) ? `<p class="orbit-access-note">${icon("info-circle")} Wallet access is read-only. Settlement transfers are signed by the administrator.</p>` : "")
      + (role === "admin" && ["approvals", "members", "settlement"].includes(finalPage) ? `<p class="orbit-access-note">${icon("info-circle")} Settlement moves real assets. Confirm keys and RPC endpoints before sweeping.</p>` : "")
      + pages[finalPage]();
    if (finalPage === "overview") renderChart();
  }

  // ------------------------------------------------------------- events
  document.addEventListener("click", (event) => {
    if (event.target.closest(".orbit-skip")) {
      event.preventDefault();
      $("#basalt-stage").focus();
      return;
    }
    if (!event.target.closest(".orbit-user-wrap")) {
      const menu = $(".orbit-user-menu");
      if (menu && !menu.hidden) {
        menu.hidden = true;
        $("[data-action='avatar-menu']")?.setAttribute("aria-expanded", "false");
      }
    }
    const control = event.target.closest("[data-action]");
    if (!control) {
      const navLink = event.target.closest(".orbit-sidebar a");
      if (navLink && navLink.hash === location.hash && document.body.classList.contains("orbit-menu-open")) {
        menu(false);
        $("#basalt-stage").focus();
      }
      return;
    }
    const { action, id } = control.dataset;
    if (action === "menu") {
      menu();
      if (document.body.classList.contains("orbit-menu-open")) $("#orbit-nav a").focus();
      else $(".orbit-menu").focus();
    } else if (action === "close") {
      dialog.close();
    } else if (action === "switch-role") {
      switchRole();
    } else if (action === "avatar-menu") {
      const menu = $(".orbit-user-menu");
      if (!menu) return;
      menu.hidden = !menu.hidden;
      control.setAttribute("aria-expanded", String(!menu.hidden));
    } else if (action === "admin-view") {
      closeAndGo("admin");
    } else if (action === "sign-out") {
      signOut();
    } else if (action === "theme") {
      const theme = state.theme === "dark" ? "light" : "dark";
      state.theme = theme;
      document.documentElement.dataset.bsTheme = theme;
      OrbitAPI.put("/api/theme", { theme }).catch(() => {});
      control.innerHTML = icon(theme === "dark" ? "sun" : "moon-stars");
    } else if (action === "range") {
      range = Number(id);
      if (chart) chart.destroy();
      chart = null;
      document.querySelectorAll('[data-action="range"]').forEach((entry) => entry.setAttribute("aria-pressed", String(entry === control)));
      $("#orbit-equity").setAttribute("aria-label", `Tracked equity over ${range} days.`);
      renderChart();
    } else if (role === "admin" && Object.hasOwn(adminClicks, action)) {
      adminClicks[action](id);
    } else if (role === "user" && (!viewedUser || ["loan-detail", "bot-detail", "trade-detail", "receipt", "open-notice", "sign-approval", "skip-approval", "rebuild-approval", "wallet-for-loan", "wallet-for-bot"].includes(action)) && Object.hasOwn(userClicks, action)) {
      userClicks[action](id);
    }
  });

  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && document.body.classList.contains("orbit-menu-open") && !dialog.open) {
      menu(false);
      $(".orbit-menu").focus();
    }
  });
  document.addEventListener("input", (event) => {
    if (event.target.name === "amount" && event.target.form?.dataset.form === "apply") updateRepaymentPreview();
    if (event.target.name === "query") updateQueue(event.target);
    if (event.target.dataset.countryFilter !== undefined) {
      const picker = event.target.closest(".orbit-country");
      const selectEl = picker?.querySelector("select");
      if (selectEl) {
        const current = selectEl.value;
        selectEl.innerHTML = countryOptions(current, event.target.value);
      }
    }
  });
  document.addEventListener("change", (event) => {
    if (event.target.name === "status") updateQueue(event.target);
  });
  function updateQueue(control) {
    const queue = control.closest("[data-queue]")?.dataset.queue;
    if (!queue) return;
    queueFilters[queue][control.name] = control.value;
    const results = $("[data-queue-results]");
    if (results) results.innerHTML = queueTable(queue);
  }

  document.addEventListener("submit", async (event) => {
    const entry = event.target;
    const { form: action, id } = entry.dataset;
    if (!action) return;
    event.preventDefault();
    const handlers = role === "admin" ? adminHandlers : userHandlers;
    if (viewedUser || !Object.hasOwn(handlers, action)) return;
    if (entry.dataset.saving) return;
    const data = {};
    for (const [key, value] of new FormData(entry, event.submitter)) {
      const clean = typeof value === "string" ? value.trim() : value;
      if (data[key] === undefined) data[key] = clean;
      else data[key] = [].concat(data[key], clean);
    }
    if (event.submitter?.name) data[event.submitter.name] = event.submitter.value;
    entry.dataset.saving = "true";
    const output = entry.querySelector(".orbit-form-error");
    output.hidden = true;
    try {
      await handlers[action](data, id, event.submitter);
    } catch (error) {
      output.textContent = error.message;
      output.hidden = false;
    } finally {
      delete entry.dataset.saving;
    }
  });

  window.addEventListener("hashchange", () => {
    if (dialog.open) dialog.close();
    if (!state) return;
    render();
    $("#basalt-stage").focus({ preventScroll: true });
    window.scrollTo(0, 0);
  });

  async function boot() {
    let selected = null;
    let data;
    try {
      data = await OrbitAPI.bootstrap();
      OrbitAPI.setCsrf(data.csrf);
    } catch { return location.replace("auth.html"); }

    if (!data.user) {
      // In-wallet browser or an already-authorized extension: silent first.
      selected = await window.OrbitWallet.auto(false);
      let restored = false;
      try { restored = await window.OrbitAuth.remember(); } catch { restored = false; }
      if (!restored) {
        if (!selected) selected = await window.OrbitWallet.auto(true);
        if (!selected) return location.replace("auth.html");
        try {
          await window.OrbitAuth.signIn(selected);
          await OrbitAPI.refreshBootstrap();
          data = await OrbitAPI.bootstrap();
          OrbitAPI.setCsrf(data.csrf);
        } catch { return location.replace("auth.html"); }
      } else {
        await OrbitAPI.refreshBootstrap();
        data = await OrbitAPI.bootstrap();
        if (!data.user) return location.replace("auth.html");
        OrbitAPI.setCsrf(data.csrf);
      }
    }

    showsAs = sessionStorage.getItem(impersonationKey) || "";
    await load();
    render();
    const params = new URLSearchParams(location.search);
    // Returning from a wallet app deep link while already signed in: connect
    // the wallet now that its injected provider is available.
    if (!selected && params.get("connect") === "1") selected = await window.OrbitWallet.auto(true);
    if (selected) { try { await attachConnection(selected); } catch { /* keep session */ } }
    else await restoreConnection();

    const open = params.get("approval");
    if (open) {
      const approval = state.approvals.find((row) => row.id === open);
      if (approval) openApprovalDialog(approval);
    }
    const plan = params.get("plan");
    if (plan && state.loanPlans.some((row) => row.id === plan && row.active)) {
      await new Promise((resolve) => setTimeout(resolve, 120));
      if (user().wallet) applyDialog(plan); else walletDialog(`loan:${plan}`);
    }
    const bot = params.get("bot");
    if (bot && state.botPlans.some((row) => row.id === bot && row.active)) {
      await new Promise((resolve) => setTimeout(resolve, 120));
      if (user().wallet) subscriptionDialog(bot); else walletDialog(`bot:${bot}`);
    }
    // keep wallet/provider session fresh
    bootTimer = setInterval(() => {
      if (document.hidden) return;
      refresh().then(() => { if (location.hash === "#notifications") render(); }).catch(() => {});
    }, 45000);
  }

  // expose helpers used in the small page scope
  var exported = { applyDialog, subscriptionDialog, loanDialog };
  void exported;

  void boot();
})();
