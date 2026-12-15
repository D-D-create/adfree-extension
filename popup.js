const $ = (id) => document.getElementById(id);

const state = {
  tabId: null,
  hostKey: '',
  enabled: true,
  rules: {},
  labels: {}
};

function updateUI() {
  const list = state.hostKey && Array.isArray(state.rules[state.hostKey])
    ? state.rules[state.hostKey]
    : [];
  const labelsForSite = (state.hostKey && state.labels[state.hostKey]) || {};

  $('count').textContent = String(list.length);

  const rulesEl = $('rules');
  rulesEl.textContent = '';

  if (!state.hostKey) {
    const empty = document.createElement('li');
    empty.className = 'empty';
    empty.textContent = '此页面不支持屏蔽';
    rulesEl.appendChild(empty);
  } else if (list.length === 0) {
    const empty = document.createElement('li');
    empty.className = 'empty';
    empty.textContent = '还没有手动屏蔽的元素';
    rulesEl.appendChild(empty);
  } else {
    for (const selector of list) {
      const li = document.createElement('li');

      const textWrap = document.createElement('div');
      textWrap.className = 'rule-text';

      if (labelsForSite[selector]) {
        const label = document.createElement('span');
        label.className = 'rule-label';
        label.textContent = labelsForSite[selector];
        label.title = labelsForSite[selector];
        textWrap.appendChild(label);
      }

      const span = document.createElement('span');
      span.className = 'sel';
      span.textContent = selector;
      span.title = selector;
      textWrap.appendChild(span);

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = '移除';
      btn.addEventListener('click', () => removeRule(selector));

      li.appendChild(textWrap);
      li.appendChild(btn);
      rulesEl.appendChild(li);
    }
  }

  $('clear').hidden = list.length === 0;
  $('pick').disabled = !state.hostKey || !state.enabled;
}

async function syncNetworkRules(enabled) {
  try {
    const enabledSets = await chrome.declarativeNetRequest.getEnabledRulesets();
    const isEnabled = enabledSets.includes('ads');

    if (enabled && !isEnabled) {
      await chrome.declarativeNetRequest.updateEnabledRulesets({
        enableRulesetIds: ['ads']
      });
    } else if (!enabled && isEnabled) {
      await chrome.declarativeNetRequest.updateEnabledRulesets({
        disableRulesetIds: ['ads']
      });
    }
  } catch (error) {
    console.warn('[清爽去广告] 网络规则切换失败：', error);
  }
}

async function removeRule(selector) {
  if (!state.hostKey) return;

  const data = await chrome.storage.local.get({ customRules: {}, ruleLabels: {} });
  const rules = data.customRules || {};
  const labels = data.ruleLabels || {};
  const list = Array.isArray(rules[state.hostKey]) ? rules[state.hostKey] : [];
  const next = list.filter((item) => item !== selector);

  if (next.length > 0) {
    rules[state.hostKey] = next;
  } else {
    delete rules[state.hostKey];
  }

  if (labels[state.hostKey]) {
    delete labels[state.hostKey][selector];
    if (Object.keys(labels[state.hostKey]).length === 0) delete labels[state.hostKey];
  }

  await chrome.storage.local.set({ customRules: rules, ruleLabels: labels });
  state.rules = rules;
  state.labels = labels;
  updateUI();
}

async function clearRules() {
  if (!state.hostKey) return;

  const data = await chrome.storage.local.get({ customRules: {}, ruleLabels: {} });
  const rules = data.customRules || {};
  const labels = data.ruleLabels || {};
  delete rules[state.hostKey];
  delete labels[state.hostKey];

  await chrome.storage.local.set({ customRules: rules, ruleLabels: labels });
  state.rules = rules;
  state.labels = labels;
  updateUI();
}

async function startPicking() {
  if (!state.tabId || !state.hostKey) return;

  try {
    let response;
    try {
      response = await chrome.tabs.sendMessage(
        state.tabId,
        { type: 'START_PICKER' },
        { frameId: 0 }
      );
    } catch (_notConnected) {
      // 页面是在安装/更新扩展之前打开的，内容脚本还没注入：临时补注入一次再重试
      await chrome.scripting.executeScript({
        target: { tabId: state.tabId },
        files: ['content.js']
      });
      response = await chrome.tabs.sendMessage(
        state.tabId,
        { type: 'START_PICKER' },
        { frameId: 0 }
      );
    }

    if (!response || !response.ok) {
      $('hint').textContent = '无法开始选取，请刷新当前网页后再试。';
      return;
    }
    window.close();
  } catch (_error) {
    $('hint').textContent = '无法连接当前网页，请刷新页面后再点一次。';
  }
}

async function init() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab) return;

  state.tabId = tab.id;

  try {
    if (tab.url && /^https?:/i.test(tab.url)) {
      const url = new URL(tab.url);
      state.hostKey = url.hostname.replace(/^www\./i, '');
    }
  } catch (_error) {
    state.hostKey = '';
  }

  $('site').textContent = state.hostKey
    ? `当前网站：${state.hostKey}`
    : '当前页面不支持屏蔽';

  const data = await chrome.storage.local.get({ enabled: true, customRules: {}, ruleLabels: {} });
  state.enabled = data.enabled !== false;
  state.rules = data.customRules || {};
  state.labels = data.ruleLabels || {};
  $('enabled').checked = state.enabled;

  updateUI();
  await syncNetworkRules(state.enabled);

  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== 'local') return;

    if (changes.enabled) {
      state.enabled = changes.enabled.newValue !== false;
      $('enabled').checked = state.enabled;
    }
    if (changes.customRules) {
      state.rules = changes.customRules.newValue || {};
    }
    if (changes.ruleLabels) {
      state.labels = changes.ruleLabels.newValue || {};
    }
    updateUI();
  });
}

$('enabled').addEventListener('change', async (event) => {
  const next = event.target.checked;
  state.enabled = next;
  await chrome.storage.local.set({ enabled: next });
  await syncNetworkRules(next);
  updateUI();
});

$('pick').addEventListener('click', startPicking);
$('clear').addEventListener('click', clearRules);

init().catch((error) => {
  console.error(error);
  $('site').textContent = '读取扩展状态失败，请重新打开弹窗';
});
