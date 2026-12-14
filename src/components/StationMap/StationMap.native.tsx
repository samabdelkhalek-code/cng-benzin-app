import React, { useEffect, useRef } from 'react';
import { StyleSheet } from 'react-native';
import MapView, { Marker, Polyline, PROVIDER_GOOGLE } from 'react-native-maps';
import { FUEL_META, type Station } from '../../services/gibgas';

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
  const mapRef = useRef<MapView | null>(null);
  const hasRoute = !!route && route.length > 1;

  // Frame the whole journey instead of one point, so the route is visible at a
  // glance; initialRegion only applies on first render and cannot do this.
  useEffect(() => {
    if (!hasRoute || !mapRef.current) return;
    mapRef.current.fitToCoordinates(
      route!.map((p) => ({ latitude: p.lat, longitude: p.lng })),
      { edgePadding: { top: 40, right: 40, bottom: 40, left: 40 }, animated: true }
    );
  }, [hasRoute, route]);

  return (
    <MapView
      ref={mapRef}
      style={StyleSheet.absoluteFill}
      provider={PROVIDER_GOOGLE}
      initialRegion={{
        latitude: userLat,
        longitude: userLng,
        latitudeDelta: 0.4,
        longitudeDelta: 0.4,
      }}
      showsUserLocation
      showsMyLocationButton
    >
      {hasRoute && (
        <Polyline
          coordinates={route!.map((p) => ({ latitude: p.lat, longitude: p.lng }))}
          strokeColor="#60A5FA"
          strokeWidth={4}
        />
      )}

      {stations.map((s) => {
        const meta = FUEL_META[s.fuel] ?? FUEL_META.cng;
        return (
          <Marker
            key={s.id}
            coordinate={{ latitude: s.lat, longitude: s.lng }}
            title={s.name}
            description={
              s.price !== null ? `${s.price.toFixed(3)} €/${meta.unit}` : 'Preis unbekannt'
            }
            pinColor={colorFor?.(s) ?? meta.accent}
            onCalloutPress={() => onStationPress?.(s)}
          />
        );
      })}
    </MapView>
  );
}
