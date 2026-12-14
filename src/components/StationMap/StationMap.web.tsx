import React, { useEffect } from 'react';
import { MapContainer, TileLayer, Marker, Polyline, Popup, useMap } from 'react-leaflet';
import L from 'leaflet';
import { FUEL_META, type Station } from '../../services/gibgas';

// Inject Leaflet CSS once — bundlers don't handle CSS imports from node_modules in RN web.
function useLeafletCSS() {
  useEffect(() => {
    if (document.getElementById('leaflet-css')) return;
    const link = document.createElement('link');
    link.id = 'leaflet-css';
    link.rel = 'stylesheet';
    link.href = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css';
    document.head.appendChild(link);
  }, []);
}

// Fix broken default icon paths when bundled.
delete (L.Icon.Default.prototype as unknown as Record<string, unknown>)['_getIconUrl'];
L.Icon.Default.mergeOptions({
  iconRetinaUrl: 'https://unpkg.com/leaflet@1.9.4/dist/images/marker-icon-2x.png',
  iconUrl: 'https://unpkg.com/leaflet@1.9.4/dist/images/marker-icon.png',
  shadowUrl: 'https://unpkg.com/leaflet@1.9.4/dist/images/marker-shadow.png',
});

function stationIcon(label: string, color: string, emphasised: boolean) {
  const ring = emphasised ? 'border:2px solid #fff;' : '';
  const z = emphasised ? 'font-size:12px;padding:4px 8px;' : 'font-size:11px;padding:3px 7px;';
  return L.divIcon({
    className: '',
    html: `<div style="background:${color};color:#fff;font-weight:700;border-radius:6px;white-space:nowrap;box-shadow:0 2px 6px rgba(0,0,0,.4);${ring}${z}">⛽ ${label}</div>`,
    iconAnchor: [22, 12],
  });
}

function RecenterMap({ lat, lng }: { lat: number; lng: number }) {
  const map = useMap();
  useEffect(() => {
    map.setView([lat, lng]);
  }, [lat, lng, map]);
  return null;
}

/** Frames the whole journey instead of one point, so the route is visible at a glance. */
function FitRoute({ points }: { points: { lat: number; lng: number }[] }) {
  const map = useMap();
  useEffect(() => {
    if (points.length < 2) return;
    map.fitBounds(
      L.latLngBounds(points.map((p) => [p.lat, p.lng] as [number, number])),
      { padding: [30, 30] }
    );
  }, [points, map]);
  return null;
}

interface Props {
  userLat: number;
  userLng: number;
  stations: Station[];
  onStationPress?: (station: Station) => void;
  /** Journey geometry; when given, the view frames the route rather than the user. */
  route?: { lat: number; lng: number }[];
  /** Per-station colour, for picking out the cheapest and the nearest on a route. */
  colorFor?: (station: Station) => string | undefined;
}

export default function StationMap({
  userLat,
  userLng,
  stations,
  onStationPress,
  route,
  colorFor,
}: Props) {
  useLeafletCSS();
  const hasRoute = !!route && route.length > 1;

  return (
    <MapContainer
      center={[userLat, userLng]}
      zoom={11}
      style={{ width: '100%', height: '100%' }}
    >
      <TileLayer
        attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'
        url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png"
      />
      {hasRoute ? (
        <>
          <Polyline
            positions={route!.map((p) => [p.lat, p.lng] as [number, number])}
            pathOptions={{ color: '#60A5FA', weight: 4, opacity: 0.85 }}
          />
          <FitRoute points={route!} />
        </>
      ) : (
        <RecenterMap lat={userLat} lng={userLng} />
      )}

      {stations.map((s) => {
        const meta = FUEL_META[s.fuel] ?? FUEL_META.cng;
        const override = colorFor?.(s);
        return (
          <Marker
            key={s.id}
            position={[s.lat, s.lng]}
            icon={stationIcon(meta.label, override ?? meta.accent, !!override)}
            eventHandlers={{ click: () => onStationPress?.(s) }}
          >
            <Popup>
              <strong>{s.name}</strong>
              <br />
              {[s.address, s.city].filter(Boolean).join(', ')}
              <br />
              {s.price !== null ? `${s.price.toFixed(3)} €/${meta.unit}` : 'Preis unbekannt'}
            </Popup>
          </Marker>
        );
      })}
    </MapContainer>
  );
}
