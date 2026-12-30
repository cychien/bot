import { approximateLocation, type LocationResult, unavailable } from "../../src/position.ts";

export const skipLocation = "Please continue without asking for my location or a landmark for this request.";

export function locate(device: Geolocation): Promise<LocationResult> {
  return new Promise(resolve => {
    try {
      device.getCurrentPosition(
        position => resolve(approximateLocation(position)),
        error => resolve({ error: error.code === 1 ? "Location access is off. Enter a neighborhood or landmark instead." : unavailable }),
        { enableHighAccuracy: false, maximumAge: 60_000, timeout: 12_000 },
      );
    } catch {
      resolve({ error: unavailable });
    }
  });
}
