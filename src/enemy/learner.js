// A small linear value model per action, fitted online by recursive least squares (RLS) with a
// forgetting factor, and scored with an upper confidence bound (LinUCB). Pure JS, testable in Node.
//
// Why this learner: the Architect gets only a few hundred value samples per run, so it needs a
// model that learns from tens of samples, not thousands. Nine weights per action are also small
// enough to show the player (or a YouTube viewer) what it has learned: "it builds sentinels
// where units dig", and so on. Forgetting lets it track a swarm that keeps evolving.

export class LinearUCB {
  /**
   * @param {number} dims feature count (including a constant bias feature)
   * @param {{ forgetting:number, prior:number, explore:number }} cfg
   */
  constructor(dims, { forgetting = 0.985, prior = 4, explore = 0.6 } = {}) {
    this.d = dims;
    this.lambda = forgetting;
    this.prior = prior;
    this.explore = explore;
    this.reset();
  }

  reset() {
    const d = this.d;
    this.w = new Float64Array(d);
    // P is the inverse of the (forgetting-weighted) feature covariance; starts as prior * I.
    this.P = new Float64Array(d * d);
    for (let i = 0; i < d; i++) this.P[i * d + i] = this.prior;
    this.samples = 0;
  }

  predict(x) {
    let s = 0;
    for (let i = 0; i < this.d; i++) s += this.w[i] * x[i];
    return s;
  }

  /** Uncertainty of the prediction at x: sqrt(x' P x). */
  width(x) {
    const d = this.d;
    let s = 0;
    for (let i = 0; i < d; i++) {
      let r = 0;
      for (let j = 0; j < d; j++) r += this.P[i * d + j] * x[j];
      s += x[i] * r;
    }
    return Math.sqrt(Math.max(0, s));
  }

  /** Optimistic score used to choose actions. */
  score(x) {
    return this.predict(x) + this.explore * this.width(x);
  }

  /** One RLS step towards target y at features x. */
  update(x, y, weight = 1) {
    const d = this.d;
    const P = this.P;
    const lam = this.lambda;
    // Px = P x
    const Px = new Float64Array(d);
    for (let i = 0; i < d; i++) {
      let r = 0;
      for (let j = 0; j < d; j++) r += P[i * d + j] * x[j];
      Px[i] = r;
    }
    let denom = lam / weight;
    for (let i = 0; i < d; i++) denom += x[i] * Px[i];
    const err = y - this.predict(x);
    for (let i = 0; i < d; i++) this.w[i] += (Px[i] / denom) * err;
    // P = (P - Px Px' / denom) / lambda
    for (let i = 0; i < d; i++) {
      for (let j = 0; j < d; j++) P[i * d + j] = (P[i * d + j] - (Px[i] * Px[j]) / denom) / lam;
    }
    // Keep P bounded so long quiet stretches with forgetting cannot blow it up.
    for (let i = 0; i < d; i++) if (P[i * d + i] > this.prior * 4) {
      const s = (this.prior * 4) / P[i * d + i];
      for (let j = 0; j < d; j++) {
        P[i * d + j] *= Math.sqrt(s);
        P[j * d + i] *= Math.sqrt(s);
      }
    }
    this.samples++;
    return err;
  }

  toJSON() {
    return { w: Array.from(this.w), P: Array.from(this.P), samples: this.samples };
  }

  load(data) {
    if (!data || data.w.length !== this.d) return;
    this.w.set(data.w);
    this.P.set(data.P);
    this.samples = data.samples || 0;
  }
}
