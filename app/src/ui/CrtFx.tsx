/** CRT effect layers (scanlines, noise, vignette/curvature, flicker veil). Hidden unless CRT effects apply here. */
export function CrtFx() {
  return (
    <div className="crt-fx" aria-hidden="true">
      <i className="fx-scan" />
      <i className="fx-noise" />
      <i className="fx-vig" />
      <i className="fx-flick" />
    </div>
  );
}
