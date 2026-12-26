// admin-ui-standard: v1
import { GoogleMap, Marker, useJsApiLoader } from '@react-google-maps/api';
import { ActionFeedback, Card } from '../../../components/ui';

const MAPS_KEY = import.meta.env.VITE_GOOGLE_MAPS_API_KEY || '';
const HOME_AREA = { lat: 27.4467, lng: -82.4357 };

function LoadedMap({ point, onPick }) {
  const { isLoaded, loadError } = useJsApiLoader({ id: 'google-map-script', googleMapsApiKey: MAPS_KEY });
  if (loadError) return null;
  const picked = ({ latLng }) => onPick({ lat: latLng.lat(), lng: latLng.lng() });
  return (
    <Card className="grid h-56 place-items-center overflow-hidden">
      {isLoaded ? (
        <GoogleMap mapContainerStyle={{ width: '100%', height: '100%' }} center={point || HOME_AREA} zoom={point ? 18 : 11} onClick={picked}
          options={{ mapTypeId: 'hybrid', streetViewControl: false, fullscreenControl: false }}>
          {point && <Marker position={point} draggable onDragEnd={picked} />}
        </GoogleMap>
      ) : <ActionFeedback>Loading</ActionFeedback>}
    </Card>
  );
}

/** Where an entrance is, seen from above. A tap, or dragging the pin, picks another point. Without a map the point is typed. */
export default function PinMap(props) {
  return MAPS_KEY ? <LoadedMap {...props} /> : null;
}
