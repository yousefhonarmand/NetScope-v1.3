/* popup.js — NetScope popup script
   Author: Yousef Honarmand
   License: MIT
   */

const UPDATE_INTERVAL = 10000; // 10s
let interval;
let site1Countdown, site2Countdown;

/* ------- storage helpers (promise wrappers for chrome.storage.sync) ------- */
function storageGet(key) {
  return new Promise((resolve) => {
    try {
      chrome.storage.sync.get(key, (res) => resolve(res || {}));
    } catch (e) {
      // fallback for environments that return a promise
      (async () => {
        const res = await chrome.storage.sync.get(key);
        resolve(res || {});
      })();
    }
  });
}
function storageSet(obj) {
  return new Promise((resolve) => {
    chrome.storage.sync.set(obj, () => resolve());
  });
}
function storageRemove(keys) {
  return new Promise((resolve) => {
    chrome.storage.sync.remove(keys, () => resolve());
  });
}

/* ---------------- utility functions ---------------- */
function extractHostname(input) {
  try {
    return new URL(input).hostname;
  } catch {
    return input.trim();
  }
}
function formatDuration(ms) {
  let seconds = Math.floor(ms / 1000);
  let minutes = Math.floor(seconds / 60);
  let hours = Math.floor(minutes / 60);
  seconds = seconds % 60;
  minutes = minutes % 60;
  if (hours > 0) return `${hours} hour${hours > 1 ? "s" : ""}`;
  if (minutes > 0) return `${minutes} minute${minutes > 1 ? "s" : ""}`;
  return `${seconds} second${seconds > 1 ? "s" : ""}`;
}

/* ---------------- network / lookup helpers ---------------- */
async function getIPs(hostname, type) {
  try {
    const res = await fetch(
      `https://dns.google/resolve?name=${encodeURIComponent(
        hostname
      )}&type=${type}`
    );
    const data = await res.json();
    return data && data.Answer
      ? data.Answer.map((a) => a.data).join(", ")
      : "Not detected";
  } catch (e) {
    return "Not detected";
  }
}

async function getIPInfo(ipType = "user", hostname = null) {
  const apiUrl = hostname
    ? `https://ipwhois.app/json/${encodeURIComponent(hostname)}`
    : "https://ipwhois.app/json/";
  try {
    const start = performance.now();
    const res = await fetch(apiUrl);
    const data = await res.json();
    const end = performance.now();

    if (!data.ip) throw new Error("No IP data");

    document.getElementById(`${ipType}-ipv4`).textContent =
      data.ip || "Unavailable";
    const ipv6 =
      data.ipv6 && data.ipv6 !== data.ip ? data.ipv6 : "Not detected";
    document.getElementById(`${ipType}-ipv6`).textContent = ipv6;

    document.getElementById(`${ipType}-isp`).textContent =
      data.org || data.isp || "Unknown";
    document.getElementById(`${ipType}-country`).textContent =
      data.country || "Unknown";
    document.getElementById(`${ipType}-flag`).src = data.country_flag || "";

    const cityRegion = `${data.city || "Unknown"}, ${data.region || "Unknown"}`;
    document.getElementById(`${ipType}-city-region`).textContent = cityRegion;

    document.getElementById(`${ipType}-latency`).textContent = Math.round(
      end - start
    );
  } catch (err) {
    console.error(err);
    ["ipv4", "ipv6", "isp", "country", "city-region", "latency"].forEach(
      (field) => {
        const el = document.getElementById(`${ipType}-${field}`);
        if (el) el.textContent = "Unavailable";
      }
    );
  }
}

/* ----------------- UPDATED: getDestInfo (tries API then DNS AAAA) ----------------- */
async function getDestInfo() {
  try {
    const [tab] = await chrome.tabs.query({
      active: true,
      currentWindow: true,
    });
    const hostname = new URL(tab.url).hostname;

    const start = performance.now();
    const res = await fetch(
      `https://ipwhois.app/json/${encodeURIComponent(hostname)}`
    );
    const data = await res.json();
    const end = performance.now();

    // IPv4: prefer API result, fallback to DNS A
    let destIp = data.ip || "";
    if (!destIp || destIp === "") {
      const aRecords = await getIPs(hostname, "A");
      destIp =
        aRecords && aRecords !== "Not detected"
          ? aRecords.split(",")[0]
          : "Unavailable";
    }
    document.getElementById("dest-ip").textContent = destIp || "Unavailable";

    // IPv6: prefer API.ipv6, otherwise fallback to DNS AAAA lookup
    let ipv6 = data.ipv6 && data.ipv6 !== data.ip ? data.ipv6 : null;
    if (!ipv6) {
      const aaaaRecords = await getIPs(hostname, "AAAA");
      ipv6 =
        aaaaRecords && aaaaRecords !== "Not detected"
          ? aaaaRecords
          : "Not detected";
    }
    document.getElementById("dest-ipv6").textContent = ipv6 || "Not detected";

    // owner / link
    const ownerText = data.org || data.isp || hostname || "Unknown";
    document.getElementById("dest-owner").textContent = ownerText;
    document.getElementById(
      "dest-owner"
    ).href = `https://www.google.com/search?q=${encodeURIComponent(ownerText)}`;

    document.getElementById("dest-country").textContent =
      data.country || "Unknown";
    document.getElementById("dest-flag").src = data.country_flag || "";

    const cityRegion = `${data.city || "Unknown"}, ${data.region || "Unknown"}`;
    document.getElementById("dest-city-region").textContent = cityRegion;

    document.getElementById("dest-latency").textContent = Math.round(
      end - start
    );

    const cdnDetected = /cloudflare/i.test(data.org || "") ? "Yes" : "No";
    document.getElementById("dest-cdn").textContent = cdnDetected;
  } catch (err) {
    console.error(err);
    ["ip", "ipv6", "city-region", "latency", "cdn"].forEach((field) => {
      const el = document.getElementById(`dest-${field}`);
      if (el) el.textContent = "Unavailable";
    });
  }
}
/* ------------------------------------------------------------------------------- */

/* ---------------- core: getHostInfo (compare) ---------------- */
async function getHostInfo(prefix, input) {
  const hostname = extractHostname(input);
  if (!hostname) return;

  const container = document.getElementById(`${prefix}-container`);
  container.classList.remove("offline");

  const statusKey = `${prefix}-lastStatus`;
  const offlineTimeKey = `${prefix}-offlineTime`;
  const logsKey = `${prefix}-logs`;

  // small optimization: fetch both keys in a single storageGet call
  const stored = await storageGet([statusKey, offlineTimeKey]);
  const lastStatus = stored[statusKey] || "Unknown";
  const offlineTime = stored[offlineTimeKey] || null;

  let currentStatus = "Online";
  let notify = false;
  let addOnlineLog = false;

  try {
    const start = performance.now();
    const res = await fetch(
      `https://ipwhois.app/json/${encodeURIComponent(hostname)}`
    );
    const data = await res.json();
    const end = performance.now();

    if (!data.ip) throw new Error("No IP data");

    document.getElementById(`${prefix}-owner`).textContent =
      data.org || data.isp || "Unknown";
    document.getElementById(
      `${prefix}-owner`
    ).href = `https://www.google.com/search?q=${encodeURIComponent(
      data.org || data.isp || ""
    )}`;

    document.getElementById(`${prefix}-latency`).textContent = Math.round(
      end - start
    );
    const cdn = /cloudflare/i.test(data.org || "") ? "Yes" : "No";
    document.getElementById(`${prefix}-cdn`).textContent = cdn;
    document.getElementById(`${prefix}-status`).textContent = "Online";

    // get real A and AAAA records
    const [aRecords, aaaaRecords] = await Promise.all([
      getIPs(hostname, "A"),
      getIPs(hostname, "AAAA"),
    ]);
    document.getElementById(`${prefix}-ipv4s`).textContent =
      aRecords || "Not detected";
    document.getElementById(`${prefix}-ipv6s`).textContent =
      aaaaRecords || "Not detected";

    // update lastUpdate (for timer UI)
    await storageSet({ [`${prefix}-lastUpdate`]: Date.now() });

    if (lastStatus === "Offline" && offlineTime) {
      addOnlineLog = true;
    }
  } catch (err) {
    console.error(err);
    currentStatus = "Offline";
    document.getElementById(`${prefix}-status`).textContent = "Offline";
    container.classList.add("offline");

    ["ipv4s", "ipv6s", "latency", "cdn"].forEach((field) => {
      const el = document.getElementById(`${prefix}-${field}`);
      if (el) el.textContent = "Unavailable";
    });
    document.getElementById(`${prefix}-owner`).textContent = "Unavailable";
    document.getElementById(`${prefix}-owner`).href = "#";

    if (lastStatus !== "Offline") {
      notify = true;
      await storageSet({ [offlineTimeKey]: new Date().getTime() });
    }
  }

  await storageSet({ [statusKey]: currentStatus });

  if (notify) {
    chrome.notifications.create({
      title: "Site Offline Alert",
      message: `${hostname} is offline!`,
      iconUrl: "/icons/icon128.png",
      type: "basic",
    });

    let logs = (await storageGet(logsKey))[logsKey] || [];
    logs.push({
      time: new Date().toLocaleString(),
      status: "Offline",
      type: "offline",
    });
    if (logs.length > 10) logs = logs.slice(-10);
    await storageSet({ [logsKey]: logs });
  }

  if (addOnlineLog) {
    const currentTime = new Date().getTime();
    const durationMs = currentTime - offlineTime;
    const duration = formatDuration(durationMs);

    let logs = (await storageGet(logsKey))[logsKey] || [];
    logs.push({
      time: new Date().toLocaleString(),
      status: `Online after ${duration}`,
      type: "online",
    });
    if (logs.length > 10) logs = logs.slice(-10);
    await storageSet({ [logsKey]: logs });
    await storageRemove(offlineTimeKey);
  }

  await updateLogs(prefix);
  await updateTimer(prefix);
}

/* ---------------- logs and UI helpers ---------------- */
async function updateLogs(prefix) {
  const logsKey = `${prefix}-logs`;
  const obj = await storageGet(logsKey);
  const logs = obj[logsKey] || [];
  const logsDiv = document.getElementById(`logs${prefix.replace("site", "")}`);
  if (logsDiv) {
    logsDiv.innerHTML = logs
      .map(
        (log) => `<p class="${log.type}-log">${log.time} - ${log.status}</p>`
      )
      .join("");
  }
}

function resetHostInfo(prefix) {
  const fields = [
    "status",
    "ipv4s",
    "ipv6s",
    "owner",
    "latency",
    "cdn",
    "container",
  ];
  document.getElementById(`${prefix}-status`).textContent = "Loading...";
  document.getElementById(`${prefix}-ipv4s`).textContent = "Loading...";
  document.getElementById(`${prefix}-ipv6s`).textContent = "Loading...";
  document.getElementById(`${prefix}-owner`).textContent = "Loading...";
  document.getElementById(`${prefix}-owner`).href = "#";
  document.getElementById(`${prefix}-latency`).textContent = "Loading...";
  document.getElementById(`${prefix}-cdn`).textContent = "Loading...";
  document.getElementById(`${prefix}-container`).classList.remove("offline");
  document.getElementById(`${prefix}-timer`).textContent = "";
}

/* ---------------- timer UI ---------------- */
async function updateTimer(prefix) {
  const timerElem = document.getElementById(`${prefix}-timer`);
  const lastUpdateKey = `${prefix}-lastUpdate`;
  const obj = await storageGet(lastUpdateKey);
  const lastUpdate = obj[lastUpdateKey] || 0;
  let timeLeft = Math.max(
    0,
    Math.floor((lastUpdate + UPDATE_INTERVAL - Date.now()) / 1000)
  );

  if (!timerElem) return;
  timerElem.textContent = `(next update in ${timeLeft} sec)`;

  const countdown = setInterval(() => {
    timeLeft = Math.max(0, timeLeft - 1);
    timerElem.textContent = `(next update in ${timeLeft} sec)`;
    if (timeLeft <= 0) {
      // reset to next cycle
      timeLeft = Math.floor(UPDATE_INTERVAL / 1000);
    }
  }, 1000);

  if (prefix === "site1") {
    clearInterval(site1Countdown);
    site1Countdown = countdown;
  } else if (prefix === "site2") {
    clearInterval(site2Countdown);
    site2Countdown = countdown;
  }
}

async function startTimers() {
  const site1Input = document.getElementById("site1-input").value.trim();
  if (site1Input) await updateTimer("site1");

  const site2Input = document.getElementById("site2-input").value.trim();
  if (site2Input) await updateTimer("site2");
}

/* ---------------- compare mode loader ---------------- */
async function loadCompare() {
  document.body.style.width = "670px";

  const data = await storageGet(["site1", "site2"]);
  if (data.site1) {
    document.getElementById("site1-input").value = data.site1;
    await getHostInfo("site1", data.site1);
  }
  if (data.site2) {
    document.getElementById("site2-input").value = data.site2;
    await getHostInfo("site2", data.site2);
  }
  await updateLogs("site1");
  await updateLogs("site2");
  toggleClearIcons();

  if (interval) clearInterval(interval);
  interval = setInterval(async () => {
    const d = await storageGet(["site1", "site2"]);
    if (d.site1) await getHostInfo("site1", d.site1);
    if (d.site2) await getHostInfo("site2", d.site2);
  }, UPDATE_INTERVAL);

  await startTimers();
}

/* ---------------- clear icon toggles ---------------- */
function toggleClearIcons() {
  const site1Input = document.getElementById("site1-input");
  const clearSite1 = document.getElementById("clear-site1");
  clearSite1.style.display = site1Input.value.trim() ? "block" : "none";

  const site2Input = document.getElementById("site2-input");
  const clearSite2 = document.getElementById("clear-site2");
  clearSite2.style.display = site2Input.value.trim() ? "block" : "none";
}

/* ---------------- DOM events ---------------- */
document.addEventListener("DOMContentLoaded", () => {
  const mainMode = document.getElementById("main-mode");
  const compareMode = document.getElementById("compare-mode");
  const compareBtn = document.getElementById("compare-btn");
  const backBtn = document.getElementById("back-btn");
  const updateSite1Btn = document.getElementById("update-site1");
  const updateSite2Btn = document.getElementById("update-site2");
  const clearSite1 = document.getElementById("clear-site1");
  const clearSite2 = document.getElementById("clear-site2");
  const clearLogs1Btn = document.getElementById("clear-logs1-btn");
  const clearLogs2Btn = document.getElementById("clear-logs2-btn");
  const site1Input = document.getElementById("site1-input");
  const site2Input = document.getElementById("site2-input");

  compareBtn.addEventListener("click", () => {
    mainMode.style.opacity = "0";
    setTimeout(() => {
      mainMode.style.display = "none";
      compareMode.style.display = "flex";
      setTimeout(() => {
        compareMode.style.opacity = "1";
      }, 10);
      loadCompare();
    }, 300);
  });

  backBtn.addEventListener("click", () => {
    compareMode.style.opacity = "0";
    setTimeout(() => {
      compareMode.style.display = "none";
      mainMode.style.display = "flex";
      document.body.style.width = "350px";
      setTimeout(() => {
        mainMode.style.opacity = "1";
      }, 10);
      if (interval) clearInterval(interval);
      clearInterval(site1Countdown);
      clearInterval(site2Countdown);
    }, 300);
  });

  updateSite1Btn.addEventListener("click", async () => {
    const input = site1Input.value.trim();
    if (!input) return;
    const hostname = extractHostname(input);
    await storageSet({ site1: hostname });
    await getHostInfo("site1", input);
    await storageSet({ ["site1-lastUpdate"]: Date.now() });
    toggleClearIcons();
    await updateLogs("site1");
  });

  updateSite2Btn.addEventListener("click", async () => {
    const input = site2Input.value.trim();
    if (!input) return;
    const hostname = extractHostname(input);
    await storageSet({ site2: hostname });
    await getHostInfo("site2", input);
    await storageSet({ ["site2-lastUpdate"]: Date.now() });
    toggleClearIcons();
    await updateLogs("site2");
  });

  clearSite1.addEventListener("click", async () => {
    site1Input.value = "";
    await storageRemove([
      "site1",
      "site1-lastStatus",
      "site1-offlineTime",
      "site1-lastUpdate",
      "site1-logs",
    ]);
    resetHostInfo("site1");
    toggleClearIcons();
    await updateLogs("site1");
  });

  clearSite2.addEventListener("click", async () => {
    site2Input.value = "";
    await storageRemove([
      "site2",
      "site2-lastStatus",
      "site2-offlineTime",
      "site2-lastUpdate",
      "site2-logs",
    ]);
    resetHostInfo("site2");
    toggleClearIcons();
    await updateLogs("site2");
  });

  clearLogs1Btn.addEventListener("click", async () => {
    await storageRemove("site1-logs");
    const logs1 = document.getElementById("logs1");
    if (logs1) logs1.innerHTML = "";
  });

  clearLogs2Btn.addEventListener("click", async () => {
    await storageRemove("site2-logs");
    const logs2 = document.getElementById("logs2");
    if (logs2) logs2.innerHTML = "";
  });

  site1Input.addEventListener("input", toggleClearIcons);
  site2Input.addEventListener("input", toggleClearIcons);

  // initial load for main view
  (async function init() {
    await getIPInfo("user");
    await getDestInfo();
  })();
});
