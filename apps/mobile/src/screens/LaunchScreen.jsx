// CrewBus M5 Launch screen — harness-specific model chips, brief & direct live launch.
import React from 'react';
import {
  View,
  Text,
  TextInput,
  FlatList,
  TouchableOpacity,
  ScrollView,
  StyleSheet,
  ActivityIndicator,
} from 'react-native';
import { useStyles } from '../theme.js';
import { HeaderBar } from '../components/HeaderBar.jsx';
import { BottomNav } from '../components/BottomNav.jsx';
import { IconLaunch } from '../components/Icons.jsx';
import { ROUTES } from '../navigation/routes.js';

const PERMS = ['supervised', 'autoEdits', 'auto', 'full'];
const REASONING_LEVELS = ['default', 'low', 'medium', 'high', 'xhigh', 'max', 'none'];
const FREEHAND_MODES = ['pure', 'assist', 'guided'];
const FREEHAND_PROVIDERS = ['default', 'openai', 'anthropic'];
const PROMPT_MODES = ['auto', 'minimal', 'standard'];

// Canonical model catalog per harness matching crewbus web (HARNESS_MODELS).
// Serves as immediate offline catalog and fallback while dynamic discovery enriches it.
export const HARNESS_MODELS = {
  opencode: [
    { id: '', label: 'Default' },
    { id: 'opencode/claude-sonnet-4-6', label: 'Claude Sonnet 4.6' },
    { id: 'opencode/claude-opus-5', label: 'Claude Opus 5' },
    { id: 'opencode/gemini-3.8-flash', label: 'Gemini 3.8 Flash' },
    { id: 'opencode/gemini-3.1-pro', label: 'Gemini 3.1 Pro' },
    { id: 'opencode/gpt-6.1-sol', label: 'GPT-6.1 Sol' },
    { id: 'opencode/gpt-5-codex', label: 'GPT-5 Codex' },
    { id: 'opencode/deepseek-v4-pro', label: 'DeepSeek v4 Pro' },
    { id: 'opencode/grok-4.7', label: 'Grok 4.7' },
    { id: 'opencode-go/claude-haiku-5-5', label: 'Claude Haiku 5.5' },
    { id: 'deepseek/deepseek-r1', label: 'DeepSeek R1' },
    { id: 'anthropic/claude-3-7-sonnet', label: 'Claude 3.7 Sonnet' },
    { id: 'openai/o3-mini', label: 'o3-mini' },
  ],
  claude: [
    { id: '', label: 'Default' },
    { id: 'claude-opus-5-5', label: 'Claude Opus 5.5' },
    { id: 'claude-opus-5', label: 'Claude Opus 5' },
    { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5' },
    { id: 'claude-sonnet-5', label: 'Claude Sonnet 5' },
    { id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6' },
    { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5' },
    { id: 'claude-3-7-sonnet', label: 'Claude 3.7 Sonnet' },
  ],
  antigravity: [
    { id: '', label: 'Default' },
    { id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash' },
    { id: 'gemini-3.7-flash', label: 'Gemini 3.7 Flash' },
    { id: 'gemini-3.5-flash', label: 'Gemini 3.5 Flash' },
    { id: 'gemini-3.5-flash-lite', label: 'Gemini 3.5 Flash-Lite' },
    { id: 'gemini-3.1-pro', label: 'Gemini 3.1 Pro' },
    { id: 'gemini-4-argon', label: 'Gemini 4 Argon' },
    { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro' },
  ],
  codex: [
    { id: '', label: 'Default' },
    { id: 'gpt-6.1-sol', label: 'GPT-6.1 Sol' },
    { id: 'gpt-6-luna', label: 'GPT-6 Luna' },
    { id: 'gpt-5.6-sol', label: 'GPT-5.6 Sol' },
    { id: 'gpt-5.6-terra', label: 'GPT-5.6 Terra' },
    { id: 'gpt-5.6-luna', label: 'GPT-5.6 Luna' },
    { id: 'gpt-5-codex', label: 'GPT-5 Codex' },
    { id: 'o3-mini', label: 'o3-mini' },
    { id: 'o1', label: 'o1' },
  ],
  grok: [
    { id: '', label: 'Default' },
    { id: 'grok-4.7', label: 'Grok 4.7' },
    { id: 'grok-4.6', label: 'Grok 4.6' },
    { id: 'grok-4.3', label: 'Grok 4.3' },
    { id: 'grok-3', label: 'Grok 3' },
  ],
  cursor: [
    { id: '', label: 'Default' },
    { id: 'cursor/grok-4.7', label: 'Grok 4.7' },
    { id: 'cursor/composer', label: 'Cursor Composer' },
    { id: 'cursor/claude-opus-5', label: 'Claude Opus 5' },
    { id: 'cursor/claude-sonnet-4-6', label: 'Claude Sonnet 4.6' },
    { id: 'cursor/gpt-6.1-sol', label: 'GPT-6.1 Sol' },
    { id: 'cursor/gpt-5.5', label: 'GPT-5.5' },
  ],
  qwen: [
    { id: '', label: 'Default' },
    { id: 'qwen3.8-max', label: 'Qwen 3.8 Max' },
    { id: 'qwen3.7-plus', label: 'Qwen 3.7 Plus' },
    { id: 'qwen3.8-flash', label: 'Qwen 3.8 Flash' },
    { id: 'deepseek-v4-pro-0813', label: 'DeepSeek v4 Pro' },
  ],
  deepseek: [
    { id: '', label: 'Default' },
    { id: 'deepseek-flash', label: 'DeepSeek-V4.1-Flash' },
    { id: 'deepseek-v4-pro', label: 'DeepSeek-V4-Pro' },
  ],
};

const DEF_HARNESSES = [
  { driver: 'opencode' },
  { driver: 'claude' },
  { driver: 'antigravity' },
  { driver: 'codex' },
  { driver: 'grok' },
  { driver: 'cursor' },
  { driver: 'qwen' },
  { driver: 'deepseek' },
];

export function LaunchScreen({ ctx, navigation, route }) {
  const { T, S } = useStyles();

  const styles = React.useMemo(
    () =>
      StyleSheet.create({
        sectionLabel: {
          color: T.textSubtle,
          fontSize: 11,
          fontWeight: '700',
          textTransform: 'uppercase',
          letterSpacing: 0.5,
          marginTop: 4,
          marginBottom: 2,
        },
        chip: {
          backgroundColor: T.cardElevated,
          borderWidth: 1,
          borderColor: T.border,
          borderRadius: 16,
          paddingHorizontal: 12,
          paddingVertical: 6,
          marginRight: 6,
        },
        chipSel: {
          borderColor: T.primary,
          backgroundColor: T.primaryMuted,
        },
        chipText: {
          color: T.textMuted,
          fontSize: 12,
          fontWeight: '600',
        },
        chipTextSel: {
          color: T.text,
          fontWeight: '700',
        },
        modelChip: {
          backgroundColor: T.cardElevated,
          borderWidth: 1,
          borderColor: T.border,
          borderRadius: 12,
          paddingHorizontal: 10,
          paddingVertical: 5,
          marginRight: 6,
        },
        modelChipSel: {
          borderColor: T.amber,
          backgroundColor: T.amberMuted,
        },
        modelText: {
          color: T.textSubtle,
          fontSize: 11,
          fontWeight: '600',
        },
        modelTextSel: {
          color: T.amber,
          fontWeight: '700',
        },
        harnessNote: {
          color: T.textSubtle,
          fontSize: 11,
          marginTop: 2,
          marginBottom: 4,
        },
        textInput: {
          backgroundColor: T.cardElevated,
          borderWidth: 1,
          borderColor: T.border,
          borderRadius: 8,
          paddingHorizontal: 12,
          paddingVertical: 9,
          color: T.text,
          fontSize: 13,
        },
        subLabel: {
          color: T.textSubtle,
          fontSize: 11,
          fontWeight: '600',
        },
        stepBtn: {
          backgroundColor: T.cardElevated,
          borderWidth: 1,
          borderColor: T.border,
          borderRadius: 6,
          width: 30,
          height: 30,
          alignItems: 'center',
          justifyContent: 'center',
        },
        permChip: {
          paddingHorizontal: 7,
          paddingVertical: 4,
          borderRadius: 6,
          backgroundColor: T.cardElevated,
          borderWidth: 1,
          borderColor: T.border,
        },
        permChipSel: {
          borderColor: T.emerald,
          backgroundColor: T.emeraldMuted,
        },
        permText: {
          color: T.textSubtle,
          fontSize: 10,
          fontWeight: '600',
        },
        permTextSel: {
          color: T.emerald,
          fontWeight: '700',
        },
        briefInput: {
          backgroundColor: T.cardElevated,
          borderWidth: 1,
          borderColor: T.border,
          borderRadius: 8,
          padding: 10,
          color: T.text,
          minHeight: 90,
          textAlignVertical: 'top',
          fontSize: 13,
        },
        launchBtn: {
          backgroundColor: T.primary,
          borderRadius: 10,
          paddingVertical: 14,
          paddingHorizontal: 16,
          flexDirection: 'row',
          alignItems: 'center',
          justifyContent: 'center',
          gap: 8,
          marginTop: 4,
        },
        launchBtnDisabled: {
          opacity: 0.5,
        },
        launchBtnText: {
          color: T.onPrimary,
          fontSize: 14,
          fontWeight: '700',
        },
      }),
    [T],
  );

  const [harnesses, setHarnesses] = React.useState([]);
  const [catalog, setCatalog] = React.useState(null);
  const [selectedHarnesses, setSelectedHarnesses] = React.useState(['opencode']);
  const [model, setModel] = React.useState('');
  const [customModel, setCustomModel] = React.useState('');
  const [cwd, setCwd] = React.useState('');
  const [count, setCount] = React.useState(1);
  const [brief, setBrief] = React.useState('');
  const [permission, setPermission] = React.useState('supervised');
  const [reasoning, setReasoning] = React.useState('default');
  const [freehandMode, setFreehandMode] = React.useState('pure');
  const [contextWindow, setContextWindow] = React.useState('');
  const [verifyCmd, setVerifyCmd] = React.useState('');
  const [showAdvanced, setShowAdvanced] = React.useState(false);
  const [provider, setProvider] = React.useState('default');
  const [apiBase, setApiBase] = React.useState('');
  const [apiKeyEnv, setApiKeyEnv] = React.useState('');
  const [maxOutputTokens, setMaxOutputTokens] = React.useState('');
  const [legThreshold, setLegThreshold] = React.useState('');
  const [noLegReset, setNoLegReset] = React.useState(false);
  const [maxVerifyRetries, setMaxVerifyRetries] = React.useState('');
  const [promptMode, setPromptMode] = React.useState('auto');
  const [launching, setLaunching] = React.useState(false);
  const [status, setStatus] = React.useState('Configure launch.');

  const currentApi = () =>
    ctx.getApi ? ctx.getApi() : ctx.apiFor(ctx.connection.getState().route);

  const loadHarnesses = async () => {
    try {
      const api = currentApi();
      const [hData, mData, wsData] = await Promise.all([
        api.fetchHarnesses().catch(() => null),
        api.fetchModels ? api.fetchModels().catch(() => null) : null,
        api.fetchWorkspace ? api.fetchWorkspace().catch(() => null) : null,
      ]);

      if (hData) {
        const list = Array.isArray(hData) ? hData : hData.harnesses || hData.items || [];
        setHarnesses(list);
        const found = list
          .filter((h) => h.found === true)
          .map((h) => String(h.driver || h.name));
        if (found.length > 0) {
          setSelectedHarnesses((prev) => {
            const valid = prev.filter((h) => found.includes(h));
            return valid.length > 0 ? valid : [found[0]];
          });
        }
        setStatus(`${list.length} harnesses (${found.length} installed)`);
      }

      if (mData && typeof mData === 'object') {
        const cat = (mData && mData.models) ? mData.models : mData;
        setCatalog(cat);
      }

      if (wsData && wsData.cwd) {
        setCwd(wsData.cwd);
      }
    } catch (e) {
      setStatus(`offline — ${String((e && e.message) || 'check relay')}`);
    }
  };

  React.useEffect(() => {
    loadHarnesses().catch(() => null);
  }, []);

  const handleToggleHarness = (d) => {
    setSelectedHarnesses((prev) => {
      let next;
      if (prev.includes(d)) {
        if (prev.length <= 1) return prev; // At least one harness required
        next = prev.filter((h) => h !== d);
      } else {
        next = [...prev, d];
      }
      if (count < next.length) {
        setCount(next.length);
      }
      return next;
    });
  };

  const doLaunch = async () => {
    if (!brief.trim() || launching) return;
    const isFreehandSelected = selectedHarnesses.includes('freehand');
    const trimmedKeyEnv = apiKeyEnv.trim();
    if (isFreehandSelected && trimmedKeyEnv && /^sk-/i.test(trimmedKeyEnv)) {
      setStatus('apiKeyEnv must be an env var name (e.g. OPENAI_API_KEY), never a raw key.');
      return;
    }
    setLaunching(true);
    setStatus('Launching agents…');
    try {
      const api = currentApi();
      const effectiveModel = model === '__custom__' ? customModel.trim() : model;
      const payload = {
        from: 'mobile',
        token: '',
        harness: selectedHarnesses.join(','),
        harnesses: selectedHarnesses,
        count: Math.max(count, selectedHarnesses.length),
        body: brief,
        permission,
        dryRun: false,
      };
      if (effectiveModel) payload.model = effectiveModel;
      if (cwd.trim()) payload.cwd = cwd.trim();
      if (reasoning && reasoning !== 'default') payload.reasoning = reasoning;
      if (isFreehandSelected) {
        if (freehandMode && freehandMode !== 'pure') payload.freehandMode = freehandMode;
        const cw = Number(contextWindow.trim());
        if (contextWindow.trim() && cw > 0) payload.contextWindow = cw;
        if (verifyCmd.trim()) payload.verifyCmd = verifyCmd.trim();
        if (provider && provider !== 'default') payload.provider = provider;
        if (apiBase.trim()) payload.apiBase = apiBase.trim();
        if (trimmedKeyEnv) payload.apiKeyEnv = trimmedKeyEnv;
        const mot = Number(maxOutputTokens.trim());
        if (maxOutputTokens.trim() && mot > 0) payload.maxOutputTokens = mot;
        const lt = Number(legThreshold.trim());
        if (legThreshold.trim() && lt >= 0.5 && lt <= 0.95) payload.legThreshold = lt;
        if (noLegReset) payload.noLegReset = true;
        const mvr = Number(maxVerifyRetries.trim());
        if (maxVerifyRetries.trim() && Number.isInteger(mvr) && mvr >= 0) payload.maxVerifyRetries = mvr;
        if (promptMode && promptMode !== 'auto') payload.promptMode = promptMode;
      }
      const res = await api.launch(payload);
      if (api.setWorkspace && cwd.trim()) {
        api.setWorkspace(cwd.trim()).catch(() => null);
      }
      const names = res.workers ? res.workers.map((w) => w.name).join(', ') : '';
      setStatus(`Launched: ${names || res.crewId || res.batch || 'ok'}`);
      setBrief('');
      if (navigation) {
        navigation.navigate(ROUTES.Briefs);
      }
    } catch (e) {
      setStatus(`launch failed: ${String((e && e.message) || e)}`);
    } finally {
      setLaunching(false);
    }
  };

  React.useEffect(() => {
    if (route && route.params && route.params.initialPrompt) {
      setBrief(route.params.initialPrompt);
    }
  }, [route]);

  const harnessList = harnesses.length ? harnesses : DEF_HARNESSES;
  const primaryHarness = selectedHarnesses[0] || 'opencode';

  // Compute models specific to the primary selected harness
  const modelsList = React.useMemo(() => {
    const baseList = HARNESS_MODELS[primaryHarness] || [{ id: '', label: 'Default' }];
    const items = [...baseList];
    const cat = (catalog && catalog.models) ? catalog.models : catalog;
    if (cat && Array.isArray(cat[primaryHarness])) {
      const existing = new Set(items.map((m) => m.id));
      for (const m of cat[primaryHarness]) {
        if (!existing.has(m.id)) {
          const l = (m.label || m.id).split('(')[0].trim().slice(0, 22);
          items.push({ id: m.id, label: l });
          existing.add(m.id);
        }
      }
    }
    items.push({ id: '__custom__', label: 'Custom…' });
    return items;
  }, [catalog, primaryHarness]);

  return (
    <View style={S.screen}>
      <HeaderBar
        title="Launch Task"
        statusText={status}
        navigation={navigation}
        rightTitle="Detect"
        onRightPress={loadHarnesses}
      />
      <ScrollView
        style={S.body}
        contentContainerStyle={{ gap: 10, paddingBottom: 24 }}
      >
        <Text style={styles.sectionLabel}>Harnesses (Multi-Select)</Text>
        <FlatList
          horizontal
          showsHorizontalScrollIndicator={false}
          data={harnessList}
          keyExtractor={(h, i) => String(h.driver || h.name || i)}
          renderItem={({ item }) => {
            const d = String(item.driver || item.name);
            const isSel = selectedHarnesses.includes(d);
            const isFound = item.found === true;
            return (
              <TouchableOpacity
                style={[styles.chip, isSel && styles.chipSel]}
                onPress={() => handleToggleHarness(d)}
              >
                <Text style={[styles.chipText, isSel && styles.chipTextSel]}>
                  {isSel ? '✓ ' : (isFound ? '● ' : '')}
                  {d}
                </Text>
              </TouchableOpacity>
            );
          }}
        />
        <Text style={styles.harnessNote}>
          {selectedHarnesses.length > 1
            ? `Cross-harness crew: ${selectedHarnesses.join(', ')} (${selectedHarnesses.length} selected for cross-harness DM)`
            : `Single harness: ${selectedHarnesses[0]} (tap others to form cross-harness crew)`}
        </Text>

        <Text style={styles.sectionLabel}>
          Model ({primaryHarness})
        </Text>
        <FlatList
          horizontal
          showsHorizontalScrollIndicator={false}
          data={modelsList}
          keyExtractor={(m) => m.id || 'def'}
          renderItem={({ item }) => (
            <TouchableOpacity
              style={[
                styles.modelChip,
                model === item.id && styles.modelChipSel,
              ]}
              onPress={() => setModel(item.id)}
            >
              <Text
                style={[
                  styles.modelText,
                  model === item.id && styles.modelTextSel,
                ]}
              >
                {item.label}
              </Text>
            </TouchableOpacity>
          )}
        />
        {model === '__custom__' ? (
          <View style={{ gap: 4, marginTop: 2 }}>
            <Text style={styles.subLabel}>Custom Model Identifier</Text>
            <TextInput
              style={styles.textInput}
              value={customModel}
              onChangeText={setCustomModel}
              placeholder="e.g. openai/gpt-5-preview, ollama/llama3.3, deepseek/r1"
              placeholderTextColor={T.textSubtle}
              autoCapitalize="none"
              autoCorrect={false}
            />
          </View>
        ) : null}

        <Text style={styles.sectionLabel}>Reasoning</Text>
        <ScrollView horizontal showsHorizontalScrollIndicator={false}>
          <View style={{ flexDirection: 'row', gap: 6 }}>
            {REASONING_LEVELS.map((r) => (
              <TouchableOpacity
                key={r}
                style={[styles.permChip, reasoning === r && styles.permChipSel]}
                onPress={() => setReasoning(r)}
              >
                <Text style={[styles.permText, reasoning === r && styles.permTextSel]}>
                  {r}
                </Text>
              </TouchableOpacity>
            ))}
          </View>
        </ScrollView>

        {selectedHarnesses.includes('freehand') ? (
          <View style={{ gap: 8, marginTop: 4 }}>
            <Text style={styles.sectionLabel}>Freehand Options</Text>
            <View style={{ flexDirection: 'row', gap: 6 }}>
              {FREEHAND_MODES.map((m) => (
                <TouchableOpacity
                  key={m}
                  style={[styles.modelChip, freehandMode === m && styles.modelChipSel]}
                  onPress={() => setFreehandMode(m)}
                >
                  <Text style={[styles.modelText, freehandMode === m && styles.modelTextSel]}>
                    {m}
                  </Text>
                </TouchableOpacity>
              ))}
            </View>
            <View style={{ flexDirection: 'row', gap: 8 }}>
              <View style={{ flex: 1, gap: 4 }}>
                <Text style={styles.subLabel}>Context Window</Text>
                <TextInput
                  style={styles.textInput}
                  value={contextWindow}
                  onChangeText={setContextWindow}
                  placeholder="32768"
                  placeholderTextColor={T.textSubtle}
                  keyboardType="numeric"
                />
              </View>
              <View style={{ flex: 1, gap: 4 }}>
                <Text style={styles.subLabel}>Verify Command</Text>
                <TextInput
                  style={styles.textInput}
                  value={verifyCmd}
                  onChangeText={setVerifyCmd}
                  placeholder="npm test"
                  placeholderTextColor={T.textSubtle}
                  autoCapitalize="none"
                  autoCorrect={false}
                />
              </View>
            </View>
            <TouchableOpacity onPress={() => setShowAdvanced((v) => !v)}>
              <Text style={styles.subLabel}>
                {showAdvanced ? '▾ Hide Advanced Freehand Options' : '▸ Advanced Freehand Options'}
              </Text>
            </TouchableOpacity>
            {showAdvanced ? (
              <View style={{ gap: 6 }}>
                <Text style={styles.subLabel}>Provider</Text>
                <View style={{ flexDirection: 'row', gap: 6 }}>
                  {FREEHAND_PROVIDERS.map((p) => (
                    <TouchableOpacity
                      key={p}
                      style={[styles.permChip, provider === p && styles.permChipSel]}
                      onPress={() => setProvider(p)}
                    >
                      <Text style={[styles.permText, provider === p && styles.permTextSel]}>{p}</Text>
                    </TouchableOpacity>
                  ))}
                </View>
                <Text style={styles.subLabel}>API Base URL (optional)</Text>
                <TextInput
                  style={styles.textInput}
                  value={apiBase}
                  onChangeText={setApiBase}
                  placeholder="https://api.openai.com"
                  placeholderTextColor={T.textSubtle}
                  autoCapitalize="none"
                  autoCorrect={false}
                />
                <Text style={styles.subLabel}>API Key Env Var Name (never a raw key)</Text>
                <TextInput
                  style={styles.textInput}
                  value={apiKeyEnv}
                  onChangeText={setApiKeyEnv}
                  placeholder="OPENAI_API_KEY"
                  placeholderTextColor={T.textSubtle}
                  autoCapitalize="none"
                  autoCorrect={false}
                />
                <View style={{ flexDirection: 'row', gap: 8 }}>
                  <View style={{ flex: 1, gap: 4 }}>
                    <Text style={styles.subLabel}>Max Output Tokens</Text>
                    <TextInput
                      style={styles.textInput}
                      value={maxOutputTokens}
                      onChangeText={setMaxOutputTokens}
                      placeholder="8192"
                      placeholderTextColor={T.textSubtle}
                      keyboardType="numeric"
                    />
                  </View>
                  <View style={{ flex: 1, gap: 4 }}>
                    <Text style={styles.subLabel}>Leg Threshold</Text>
                    <TextInput
                      style={styles.textInput}
                      value={legThreshold}
                      onChangeText={setLegThreshold}
                      placeholder="0.85"
                      placeholderTextColor={T.textSubtle}
                      keyboardType="decimal-pad"
                    />
                  </View>
                </View>
                <View style={{ flexDirection: 'row', gap: 8, alignItems: 'center' }}>
                  <View style={{ flex: 1, gap: 4 }}>
                    <Text style={styles.subLabel}>Max Verify Retries</Text>
                    <TextInput
                      style={styles.textInput}
                      value={maxVerifyRetries}
                      onChangeText={setMaxVerifyRetries}
                      placeholder="2"
                      placeholderTextColor={T.textSubtle}
                      keyboardType="numeric"
                    />
                  </View>
                  <TouchableOpacity
                    style={[styles.permChip, noLegReset && styles.permChipSel, { marginTop: 18 }]}
                    onPress={() => setNoLegReset((v) => !v)}
                  >
                    <Text style={[styles.permText, noLegReset && styles.permTextSel]}>
                      {noLegReset ? '✓ noLegReset' : 'noLegReset'}
                    </Text>
                  </TouchableOpacity>
                </View>
                <Text style={styles.subLabel}>Prompt Mode</Text>
                <View style={{ flexDirection: 'row', gap: 6 }}>
                  {PROMPT_MODES.map((pm) => (
                    <TouchableOpacity
                      key={pm}
                      style={[styles.permChip, promptMode === pm && styles.permChipSel]}
                      onPress={() => setPromptMode(pm)}
                    >
                      <Text style={[styles.permText, promptMode === pm && styles.permTextSel]}>{pm}</Text>
                    </TouchableOpacity>
                  ))}
                </View>
              </View>
            ) : null}
          </View>
        ) : null}

        <Text style={styles.sectionLabel}>Target Codebase Folder (cwd)</Text>
        <TextInput
          style={styles.textInput}
          value={cwd}
          onChangeText={setCwd}
          placeholder="Path where agents edit code and run tests"
          placeholderTextColor={T.textSubtle}
          autoCapitalize="none"
          autoCorrect={false}
        />

        <View style={[S.row, { marginTop: 4 }]}>
          <TouchableOpacity
            style={styles.stepBtn}
            onPress={() => setCount((c) => Math.max(selectedHarnesses.length, c - 1))}
          >
            <Text style={S.btnText}>-</Text>
          </TouchableOpacity>
          <Text style={[S.text, { fontWeight: '700' }]}>Workers: {count}</Text>
          <TouchableOpacity
            style={styles.stepBtn}
            onPress={() => setCount((c) => Math.min(20, c + 1))}
          >
            <Text style={S.btnText}>+</Text>
          </TouchableOpacity>
          <View
            style={{
              flex: 1,
              flexDirection: 'row',
              gap: 4,
              justifyContent: 'flex-end',
            }}
          >
            {PERMS.map((p) => (
              <TouchableOpacity
                key={p}
                style={[styles.permChip, p === permission && styles.permChipSel]}
                onPress={() => setPermission(p)}
              >
                <Text
                  style={[
                    styles.permText,
                    p === permission && styles.permTextSel,
                  ]}
                >
                  {p}
                </Text>
              </TouchableOpacity>
            ))}
          </View>
        </View>

        <TextInput
          style={styles.briefInput}
          value={brief}
          onChangeText={setBrief}
          placeholder="Task instructions for agents…"
          placeholderTextColor={T.textSubtle}
          multiline
          numberOfLines={3}
        />

        <TouchableOpacity
          style={[
            styles.launchBtn,
            (!brief.trim() || launching) && styles.launchBtnDisabled,
          ]}
          disabled={!brief.trim() || launching}
          onPress={doLaunch}
        >
          {launching ? (
            <ActivityIndicator size="small" color={T.onPrimary} />
          ) : (
            <IconLaunch size={18} color={T.onPrimary} />
          )}
          <Text style={styles.launchBtnText}>
            {launching ? 'Launching Agents…' : 'Launch Agents'}
          </Text>
        </TouchableOpacity>
      </ScrollView>
      <BottomNav currentRoute={ROUTES.Launch} navigation={navigation} />
    </View>
  );
}
