import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  TouchableOpacity,
  ActivityIndicator,
  TextInput,
  Pressable,
  Linking,
  Platform,
} from 'react-native';
import axios from 'axios';
import {
  FUEL_META,
  looksLikeMapsUrl,
  planRoute,
  resolveMapsUrl,
  searchPlaces,
  type Place,
  type RoutePlan,
  type RouteStation,
} from '../services/gibgas';
import { useAppStore } from '../store/useAppStore';
import StationMap from '../components/StationMap';
import type { Station } from '../services/gibgas';
import { fmtOpeningHours } from '../utils/openingHours';

const CORRIDOR_OPTIONS = [5, 10, 20];
// Deliberately not the fuel accent: these two mean "cheapest" and "closest",
// not "CNG" or "Benzin", so they must read the same on both tabs.
const CHEAPEST_COLOUR = '#22C55E';
const NEAREST_COLOUR = '#EF4444';

function fmtPrice(p: number): string {
  return p.toFixed(3).replace('.', ',');
}

/** The router's own estimate; geo.fmtTime assumes 50 km/h, which is town speed. */
function fmtDuration(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = Math.round(minutes % 60);
  return h === 0 ? `${m} min` : m === 0 ? `${h} h` : `${h} h ${m} min`;
}

function navigateTo(lat: number, lng: number) {
  const url =
    Platform.OS === 'web'
      ? `http://maps.google.com/maps?daddr=${lat},${lng}`
      : `https://www.google.com/maps/dir/?api=1&destination=${lat},${lng}&travelmode=driving`;
  Linking.openURL(url);
}

// ── Destination field ────────────────────────────────────────────────────────

function DestinationInput({
  accent,
  onPick,
  incomingUrl,
  onConsumeIncoming,
}: {
  accent: string;
  onPick: (place: Place) => void;
  /** A link shared into the app from Android, resolved like a pasted one. */
  incomingUrl: string | null;
  onConsumeIncoming: () => void;
}) {
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<Place[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const settled = useRef<string | null>(null);

  const accept = (place: Place) => {
    settled.current = place.label;
    setQuery(place.label);
    setResults([]);
    setError(null);
    onPick(place);
  };

  // A pasted Maps link is resolved rather than searched: its text is a URL, not
  // a place name, so the geocoder would make nothing of it.
  const handleMapsLink = useCallback(async (url: string) => {
    setLoading(true);
    setError(null);
    try {
      accept(await resolveMapsUrl(url));
    } catch {
      setError('Dieser Google-Maps-Link ließ sich nicht auflösen.');
    } finally {
      setLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // A share arrives as a URL, not as typing, so it is written into the field
  // and then takes the same path a paste would.
  useEffect(() => {
    if (!incomingUrl) return;
    setQuery(incomingUrl);
    onConsumeIncoming();
  }, [incomingUrl, onConsumeIncoming]);

  useEffect(() => {
    const q = query.trim();
    if (settled.current === query) return;

    if (looksLikeMapsUrl(q)) {
      handleMapsLink(q);
      return;
    }
    if (q.length < 2) {
      setResults([]);
      setError(null);
      setLoading(false);
      return;
    }

    const controller = new AbortController();
    let current = true;
    setLoading(true);
    const timer = setTimeout(async () => {
      try {
        const places = await searchPlaces(q, controller.signal);
        setResults(places);
        setError(places.length ? null : `Kein Ort gefunden für „${q}".`);
      } catch (err) {
        if (!axios.isCancel(err)) setError('Ortssuche nicht erreichbar.');
      } finally {
        if (current) setLoading(false);
      }
    }, 350);

    return () => {
      current = false;
      clearTimeout(timer);
      controller.abort();
    };
  }, [query, handleMapsLink]);

  return (
    <View>
      <View style={s.inputRow}>
        <TextInput
          style={s.input}
          placeholder="Ziel: Ort oder Google-Maps-Link einfügen"
          placeholderTextColor="#555"
          value={query}
          onChangeText={setQuery}
          onSubmitEditing={() => results[0] && accept(results[0])}
          returnKeyType="search"
          autoCorrect={false}
          autoCapitalize="none"
        />
        {loading && <ActivityIndicator color={accent} style={s.inputSpinner} />}
        {query.length > 0 && !loading && (
          <TouchableOpacity
            onPress={() => {
              settled.current = '';
              setQuery('');
              setResults([]);
              setError(null);
            }}
            style={s.clear}
          >
            <Text style={s.clearTxt}>✕</Text>
          </TouchableOpacity>
        )}
      </View>

      <Text style={s.hintSmall}>
        In Google Maps auf „Teilen" tippen und den Link hier einfügen — oder einfach den Ortsnamen
        eingeben.
      </Text>

      {results.length > 0 && (
        <View style={s.results}>
          {results.map((place, i) => (
            <TouchableOpacity
              key={`${place.lat},${place.lng},${i}`}
              style={[s.result, i > 0 && s.resultDivider]}
              onPress={() => accept(place)}
            >
              <Text style={s.resultLabel} numberOfLines={1}>🏁 {place.label}</Text>
              {!!place.detail && (
                <Text style={s.resultDetail} numberOfLines={1}>{place.detail}</Text>
              )}
            </TouchableOpacity>
          ))}
        </View>
      )}

      {error && !loading && <Text style={s.error}>{error}</Text>}
    </View>
  );
}

// ── Highlight card ───────────────────────────────────────────────────────────

function Pick({
  label,
  station,
  unit,
  colour,
}: {
  label: string;
  station: RouteStation;
  unit: string;
  colour: string;
}) {
  return (
    <Pressable
      style={({ pressed }) => [s.pick, { borderColor: colour }, pressed && { opacity: 0.75 }]}
      onPress={() => navigateTo(station.lat, station.lng)}
    >
      <Text style={[s.pickLabel, { color: colour }]}>{label}</Text>
      <Text style={s.pickName} numberOfLines={1}>{station.name || 'Tankstelle'}</Text>
      <Text style={[s.pickValue, { color: colour }]}>
        {station.price !== null ? `${fmtPrice(station.price)} €/${unit}` : 'Preis k.A.'}
      </Text>
      <Text style={s.pickMeta}>
        +{station.detourKm} km Umweg · bei km {station.alongKm}
      </Text>
    </Pressable>
  );
}

// ── Station row ──────────────────────────────────────────────────────────────

function Row({ station, unit, accent }: { station: RouteStation; unit: string; accent: string }) {
  return (
    <View style={s.row}>
      <View style={s.rowHead}>
        <Text style={s.rowName} numberOfLines={1}>{station.name || 'Tankstelle'}</Text>
        {station.price !== null ? (
          <View style={[s.priceTag, { backgroundColor: accent }]}>
            <Text style={s.priceTagTxt}>{fmtPrice(station.price)} €/{unit}</Text>
          </View>
        ) : (
          <Text style={s.noPrice}>k.A.</Text>
        )}
      </View>

      <Text style={s.rowAddr} numberOfLines={1}>
        {[station.address, station.city].filter(Boolean).join(', ') || '–'}
      </Text>

      <View style={s.badges}>
        <View style={s.badge}>
          <Text style={s.badgeTxt}>km {station.alongKm}</Text>
        </View>
        <View style={s.badge}>
          <Text style={s.badgeTxt}>+{station.detourKm} km Umweg</Text>
        </View>
        {station.status === 'out_of_order' && (
          <View style={[s.badge, s.oooBadge]}>
            <Text style={s.oooTxt}>AUẞER BETRIEB</Text>
          </View>
        )}
      </View>

      {station.openingHours && (
        <Text style={s.hours} numberOfLines={1}>{fmtOpeningHours(station.openingHours)}</Text>
      )}

      <Pressable
        style={({ pressed }) => [s.navBtn, { backgroundColor: pressed ? '#333' : '#2A2A2A' }]}
        onPress={() => navigateTo(station.lat, station.lng)}
      >
        <Text style={[s.navTxt, { color: accent }]}>Navigieren →</Text>
      </Pressable>
    </View>
  );
}

// ── Screen ───────────────────────────────────────────────────────────────────

export default function RouteScreen() {
  const {
    userLocation,
    searchLocation,
    selectedFuel,
    selectedBenzinType,
    sharedDestination,
    setSharedDestination,
  } = useAppStore();
  const start = searchLocation
    ? { latitude: searchLocation.latitude, longitude: searchLocation.longitude }
    : userLocation;

  const [destination, setDestination] = useState<Place | null>(null);
  const [corridorKm, setCorridorKm] = useState(10);
  const [plan, setPlan] = useState<RoutePlan | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const meta = FUEL_META[selectedFuel];
  const accent = meta.accent;
  const clearShared = useCallback(() => setSharedDestination(null), [setSharedDestination]);

  useEffect(() => {
    if (!start || !destination) return;

    const controller = new AbortController();
    let current = true;
    setLoading(true);
    setError(null);

    // The chip promises a detour budget; leaving the route and rejoining it
    // costs about twice the distance to it, which is what the server filters on.
    planRoute(start, destination, selectedFuel, selectedBenzinType, corridorKm / 2, controller.signal)
      .then((result) => { if (current) setPlan(result); })
      .catch((err) => {
        if (axios.isCancel(err) || !current) return;
        setPlan(null);
        setError('Für diese Strecke ließ sich keine Route berechnen.');
      })
      .finally(() => { if (current) setLoading(false); });

    return () => {
      current = false;
      controller.abort();
    };
  }, [start?.latitude, start?.longitude, destination, selectedFuel, selectedBenzinType, corridorKm]);

  const priced = plan?.stations.filter((st) => st.price !== null) ?? [];
  const nearest = plan?.stations.length
    ? plan.stations.reduce((a, b) => (a.detourKm <= b.detourKm ? a : b))
    : null;
  const cheapest = priced.length
    ? priced.reduce((a, b) => (a.price! <= b.price! ? a : b))
    : null;

  // The map speaks Station; a route station carries extra fields and lacks the
  // two the map reads, so it is adapted here rather than widening the type.
  const mapStations: Station[] = (plan?.stations ?? []).map((st) => ({
    id: st.id,
    name: st.name ?? 'Tankstelle',
    address: st.address,
    city: st.city,
    lat: st.lat,
    lng: st.lng,
    price: st.price,
    openingHours: st.openingHours,
    verified: true,
    status: st.status,
    priceDate: st.priceDate,
    fuel: selectedFuel,
  }));

  const colorFor = useCallback(
    (st: Station) => {
      if (cheapest && st.id === cheapest.id) return CHEAPEST_COLOUR;
      if (nearest && st.id === nearest.id) return NEAREST_COLOUR;
      return undefined;
    },
    [cheapest, nearest]
  );

  return (
    <ScrollView style={s.root} contentContainerStyle={s.content}>
      <DestinationInput
        accent={accent}
        onPick={setDestination}
        incomingUrl={sharedDestination}
        onConsumeIncoming={clearShared}
      />

      {!start && <Text style={s.hint}>Standort wird noch ermittelt…</Text>}

      {destination && (
        <View style={s.bar}>
          <Text style={s.barLabel}>Umweg max.</Text>
          {CORRIDOR_OPTIONS.map((km) => (
            <TouchableOpacity
              key={km}
              style={[s.chip, corridorKm === km && { backgroundColor: accent }]}
              onPress={() => setCorridorKm(km)}
            >
              <Text style={[s.chipTxt, corridorKm === km && s.chipTxtOn]}>{km} km</Text>
            </TouchableOpacity>
          ))}
        </View>
      )}

      {loading && (
        <View style={s.centre}>
          <ActivityIndicator color={accent} size="large" />
          <Text style={s.hint}>Strecke wird geprüft…</Text>
        </View>
      )}

      {error && !loading && <Text style={s.error}>{error}</Text>}

      {plan && !loading && (
        <>
          <Text style={s.summary}>
            {plan.route.distanceKm.toFixed(0)} km · {fmtDuration(plan.route.durationMin)} nach{' '}
            {destination?.label}
          </Text>

          {plan.stations.length > 0 && start && (
            <>
              <View style={s.map}>
                <StationMap
                  userLat={start.latitude}
                  userLng={start.longitude}
                  stations={mapStations}
                  route={plan.route.points}
                  colorFor={colorFor}
                />
              </View>
              <View style={s.legend}>
                <View style={s.legendItem}>
                  <View style={[s.swatch, { backgroundColor: CHEAPEST_COLOUR }]} />
                  <Text style={s.legendTxt}>günstigste</Text>
                </View>
                <View style={s.legendItem}>
                  <View style={[s.swatch, { backgroundColor: NEAREST_COLOUR }]} />
                  <Text style={s.legendTxt}>geringster Umweg</Text>
                </View>
                <View style={s.legendItem}>
                  <View style={[s.swatch, { backgroundColor: accent }]} />
                  <Text style={s.legendTxt}>weitere</Text>
                </View>
              </View>
            </>
          )}

          {nearest && cheapest && (
            <View style={s.picks}>
              <Pick
                label="GERINGSTER UMWEG"
                station={nearest}
                unit={meta.unit}
                colour={NEAREST_COLOUR}
              />
              {cheapest.id !== nearest.id && (
                <Pick
                  label="GÜNSTIGSTE"
                  station={cheapest}
                  unit={meta.unit}
                  colour={CHEAPEST_COLOUR}
                />
              )}
            </View>
          )}

          {plan.stations.length === 0 ? (
            <View style={s.centre}>
              <Text style={s.hint}>
                Keine bestätigte {meta.label}-Tankstelle mit höchstens {corridorKm} km Umweg auf
                dieser Strecke.
              </Text>
              {corridorKm < 20 && (
                <TouchableOpacity
                  style={[s.retry, { backgroundColor: accent }]}
                  onPress={() => setCorridorKm(20)}
                >
                  <Text style={s.retryTxt}>Umweg auf 20 km erweitern</Text>
                </TouchableOpacity>
              )}
            </View>
          ) : (
            <>
              <Text style={s.listTitle}>
                {plan.stations.length} Stationen entlang der Strecke
              </Text>
              {plan.stations.map((station) => (
                <Row key={station.id} station={station} unit={meta.unit} accent={accent} />
              ))}
            </>
          )}
        </>
      )}
    </ScrollView>
  );
}

const s = StyleSheet.create({
  root: { flex: 1, backgroundColor: '#111' },
  content: { padding: 12, gap: 10, paddingBottom: 28 },

  inputRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  input: {
    flex: 1,
    height: 42,
    backgroundColor: '#1E1E1E',
    borderRadius: 8,
    paddingHorizontal: 12,
    color: '#EEE',
    fontSize: 14,
  },
  inputSpinner: { width: 28 },
  clear: { padding: 8 },
  clearTxt: { color: '#666', fontSize: 18, fontWeight: '700' },
  hintSmall: { color: '#555', fontSize: 11, lineHeight: 16 },

  results: { backgroundColor: '#1A1A1A', borderRadius: 8, overflow: 'hidden' },
  result: { paddingVertical: 10, paddingHorizontal: 12 },
  resultDivider: { borderTopWidth: 1, borderTopColor: '#262626' },
  resultLabel: { color: '#EEE', fontSize: 14, fontWeight: '600' },
  resultDetail: { color: '#666', fontSize: 11, marginTop: 2 },

  bar: { flexDirection: 'row', alignItems: 'center', gap: 8, flexWrap: 'wrap' },
  barLabel: { color: '#666', fontSize: 12 },
  chip: { paddingHorizontal: 12, paddingVertical: 5, borderRadius: 14, backgroundColor: '#2A2A2A' },
  chipTxt: { color: '#777', fontSize: 12, fontWeight: '600' },
  chipTxtOn: { color: '#FFF' },

  centre: { alignItems: 'center', gap: 12, paddingVertical: 28 },
  hint: { color: '#666', fontSize: 13, textAlign: 'center', lineHeight: 19 },
  error: { color: '#EF4444', fontSize: 13, lineHeight: 19 },
  summary: { color: '#AAA', fontSize: 13, fontWeight: '600' },
  listTitle: { color: '#666', fontSize: 12, marginTop: 4 },

  map: { height: 280, borderRadius: 10, overflow: 'hidden', backgroundColor: '#161616' },
  legend: { flexDirection: 'row', flexWrap: 'wrap', gap: 14, paddingHorizontal: 2 },
  legendItem: { flexDirection: 'row', alignItems: 'center', gap: 5 },
  swatch: { width: 10, height: 10, borderRadius: 3 },
  legendTxt: { color: '#777', fontSize: 11 },

  picks: { flexDirection: 'row', gap: 10 },
  pick: { flex: 1, borderWidth: 1, borderRadius: 10, padding: 11, backgroundColor: '#161616' },
  pickLabel: { fontSize: 9, fontWeight: '800', letterSpacing: 1, marginBottom: 4 },
  pickName: { color: '#EEE', fontSize: 13, fontWeight: '700', marginBottom: 3 },
  pickValue: { fontSize: 14, fontWeight: '800' },
  pickMeta: { color: '#666', fontSize: 11, marginTop: 3 },

  row: { backgroundColor: '#1A1A1A', borderRadius: 10, padding: 12, gap: 6 },
  rowHead: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  rowName: { color: '#EEE', fontSize: 14, fontWeight: '700', flex: 1 },
  priceTag: { paddingHorizontal: 8, paddingVertical: 3, borderRadius: 6 },
  priceTagTxt: { color: '#FFF', fontSize: 12, fontWeight: '800' },
  noPrice: { color: '#555', fontSize: 12, fontWeight: '600' },
  rowAddr: { color: '#666', fontSize: 12 },

  badges: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  badge: { backgroundColor: '#262626', paddingHorizontal: 8, paddingVertical: 3, borderRadius: 6 },
  badgeTxt: { color: '#AAA', fontSize: 11, fontWeight: '600' },
  oooBadge: { backgroundColor: '#450a0a', borderWidth: 1, borderColor: '#ef4444' },
  oooTxt: { color: '#ef4444', fontSize: 10, fontWeight: '900' },
  hours: { color: '#555', fontSize: 11 },

  navBtn: { marginTop: 4, paddingVertical: 8, borderRadius: 7, alignItems: 'center' },
  navTxt: { fontSize: 13, fontWeight: '700' },

  retry: { paddingHorizontal: 18, paddingVertical: 9, borderRadius: 9 },
  retryTxt: { color: '#FFF', fontWeight: '700', fontSize: 13 },
});
