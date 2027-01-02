// CrewBus M5 Fleet screen — worker cards with two-tap safe kill. JSX: not `node --check`ed.
import React from 'react';
import { View, Text, FlatList, TouchableOpacity, StyleSheet } from 'react-native';
import { useStyles } from '../theme.js';
import { HeaderBar } from '../components/HeaderBar.jsx';
import { BottomNav } from '../components/BottomNav.jsx';
import { ROUTES } from '../navigation/routes.js';

function formatTok(n) {
  const num = Number(n) || 0;
  if (num >= 1000) return `${Math.round(num / 1000)}k`;
  return String(num);
}

function formatMeterLine(m) {
  if (!m || typeof m !== 'object') return null;
  const parts = [];
  if (m.turn !== undefined && m.turn !== null) parts.push(`t${m.turn}`);
  if (m.contextTokens !== undefined || m.contextWindow) {
    const ctx = formatTok(m.contextTokens || 0);
    if (m.contextWindow) {
      const pct = Math.round(((Number(m.contextTokens) || 0) / Number(m.contextWindow)) * 100);
      parts.push(`ctx ${ctx}/${formatTok(m.contextWindow)} (${pct}%)`);
    } else {
      parts.push(`ctx ${ctx}`);
    }
  }
  if (m.leg) parts.push(`leg ${m.leg}`);
  if (m.costUsd !== undefined && m.costUsd !== null) parts.push(`$${Number(m.costUsd).toFixed(2)}`);
  const failStreak = Number(m.failStreak) || 0;
  if (m.exitReason === 'verify_failed') {
    parts.push('verify_failed');
  } else if (failStreak > 0) {
    parts.push(`fail ${failStreak}`);
  } else if (m.exitReason) {
    parts.push(m.exitReason === 'completed' ? 'ok' : String(m.exitReason));
  } else {
    parts.push('ok');
  }
  return parts.join(' · ');
}

export function FleetScreen({ ctx, navigation }) {
  const { T, S } = useStyles();
  const styles = React.useMemo(() => StyleSheet.create({
  workerCard: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', padding: 12, marginVertical: 4 },
  dot: { width: 7, height: 7, borderRadius: 4 },
  meterText: { fontSize: 11, color: T.textSubtle, fontWeight: '600' },
  meterWarn: { color: T.amber },
  meterErr: { color: T.rose },
  }), [T]);
  const [agent] = React.useState('mobile');
  const [agentToken] = React.useState('');
  const [workers, setWorkers] = React.useState([]);
  const [meters, setMeters] = React.useState({});
  const [armed, setArmed] = React.useState(null);
  const [status, setStatus] = React.useState('Fleet monitoring ready.');

  const currentApi = () => (ctx.getApi ? ctx.getApi() : ctx.apiFor(ctx.connection.getState().route));

  const load = async () => {
    try {
      const api = currentApi();
      const [data, meterData] = await Promise.all([
        api.fetchFleet(),
        api.getMeter ? api.getMeter().catch(() => null) : null,
      ]);
      const list = Array.isArray(data) ? data : data.workers || data.items || [];
      setWorkers(list);
      if (meterData && typeof meterData === 'object') {
        const map = meterData.agents && typeof meterData.agents === 'object'
          ? meterData.agents
          : (meterData.meters && typeof meterData.meters === 'object' ? meterData.meters : {});
        setMeters(map);
      }
      setStatus(`${list.length} worker${list.length === 1 ? '' : 's'} reported`);
    } catch { setStatus('offline — could not reach relay fleet'); }
  };

  React.useEffect(() => { load().catch(() => null); }, []);

  const kill = async (name) => {
    if (armed !== name) { setArmed(name); setStatus(`Tap Confirm Kill to terminate ${name}`); return; }
    setArmed(null);
    try {
      await currentApi().kill({ from: agent.trim(), agentToken, to: [name] });
      setWorkers((prev) => prev.filter((w) => (w.name || w) !== name));
      setStatus(`Killed worker ${name}`);
    } catch {
      ctx.cache.enqueue({ kind: 'kill', from: agent.trim(), agentToken, to: [name] });
      setStatus('offline — kill queued for Queue retry');
    }
  };

  return (
    <View style={S.screen}>
      <HeaderBar title="Fleet & Workers" statusText={status} navigation={navigation} rightTitle="Refresh" onRightPress={load} />
      <View style={S.body}>
        <FlatList
          data={workers}
          keyExtractor={(w, i) => String((w && w.name) || w || i)}
          ListEmptyComponent={<Text style={S.empty}>No workers running. Launch new workers from the Launch tab.</Text>}
          renderItem={({ item }) => {
            const name = String((item && item.name) || item);
            const alive = item && (item.alive === true || item.status === 'running');
            const isArmed = armed === name;
            const m = (item && item.meter) || meters[name] || null;
            const meterLine = formatMeterLine(m);
            const isErr = m && m.exitReason === 'verify_failed';
            const isWarn = m && !isErr && (Number(m.failStreak) || 0) > 0;
            return (
              <View style={[S.card, styles.workerCard]}>
                <View style={{ flex: 1, gap: 4 }}>
                  <View style={S.row}>
                    <View style={[styles.dot, { backgroundColor: alive ? T.emerald : T.textSubtle }]} />
                    <Text style={S.cardTitle}>{name}</Text>
                  </View>
                  <Text style={S.textMuted}>{item && item.pid ? `PID: ${item.pid}` : 'detached'} · {item && item.driver ? item.driver : 'worker'}</Text>
                  {meterLine ? (
                    <Text style={[styles.meterText, isWarn && styles.meterWarn, isErr && styles.meterErr]}>
                      {meterLine}
                    </Text>
                  ) : null}
                </View>
                <TouchableOpacity style={isArmed ? S.btnDanger : S.btnSecondary} onPress={() => kill(name)}>
                  <Text style={[S.btnText, isArmed && { color: T.rose }]}>{isArmed ? 'Confirm Kill' : 'Kill'}</Text>
                </TouchableOpacity>
              </View>
            );
          }}
        />
      </View>
      <BottomNav currentRoute={ROUTES.Fleet} navigation={navigation} />
    </View>
  );
}

