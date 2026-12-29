// A weather point needs neighborhood-scale accuracy. Round before it leaves the browser.
const maxAge = 300_000;

export function browserWeatherPoint(
  latitude: unknown,
  longitude: unknown,
  accuracy: unknown,
  timestamp: unknown,
  now = Date.now(),
) {
  const number = (value: unknown) =>
    typeof value === "number"
      ? value
      : typeof value === "string" && /^-?\d+(\.\d+)?$/.test(value)
        ? Number(value)
        : NaN;
  const lat = number(latitude),
    lon = number(longitude),
    radius = number(accuracy),
    time = number(timestamp);
  if (
    ![lat, lon, radius, time].every(Number.isFinite) ||
    Math.abs(lat) > 90 ||
    Math.abs(lon) > 180 ||
    radius < 0 ||
    radius > 3000 ||
    time > now + 60_000 ||
    time < now - maxAge
  )
    return;
  return { latitude: Number(lat.toFixed(2)), longitude: Number(lon.toFixed(2)) };
}

export async function readBrowserWeatherPoint(timeout: number) {
  if (!navigator.geolocation) throw new Error("Location is unavailable in this browser. Enter a city instead.");
  const position = await new Promise<GeolocationPosition>((resolve, reject) => {
    const timer = window.setTimeout(
      () => reject(new Error("Location timed out. Try again or enter a city.")),
      timeout,
    );
    navigator.geolocation.getCurrentPosition(
      (point) => {
        window.clearTimeout(timer);
        resolve(point);
      },
      (error) => {
        window.clearTimeout(timer);
        reject(
          new Error(
            error.code === 1
              ? "Location permission was declined. You can enter a city instead."
              : "Couldn’t get a location. Try again or enter a city.",
          ),
        );
      },
      { enableHighAccuracy: true, maximumAge: maxAge, timeout },
    );
  });
  const { latitude, longitude, accuracy } = position.coords;
  // Some WebKit geolocation providers return epoch microseconds. Normalize the
  // native reading before both age checks, keeping the actual acquisition time.
  const timestamp = position.timestamp >= 1e15 ? Math.floor(position.timestamp / 1000) : position.timestamp;
  const point = browserWeatherPoint(latitude, longitude, accuracy, timestamp);
  if (!point) throw new Error("This reading was too old or too broad. Try again or enter a city.");
  return { ...point, accuracy: Math.ceil(accuracy), timestamp };
}

export function weatherPointFromForm(form: FormData) {
  return browserWeatherPoint(
    form.get("latitude"),
    form.get("longitude"),
    form.get("accuracy"),
    form.get("timestamp"),
  );
}
