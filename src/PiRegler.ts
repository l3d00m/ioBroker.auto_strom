/**
 * PI-Regler mit begrenztem Ausgang und Anti-Windup.
 * Kein D-Anteil: evcc liefert nur alle ~20 s verrauschte, verzoegerte Werte, D wuerde vor allem das Rauschen verstaerken.
 */
export class PiRegler {
    private integral = 0;

    /**
     * @param kp Proportionalanteil (W Stellgroesse pro W Abweichung)
     * @param ki Integralanteil (pro Sekunde)
     */
    constructor(
        private readonly kp: number,
        private readonly ki: number,
    ) {}

    /** Ein Regelschritt. Der Integrator wird so begrenzt, dass der Ausgang in [min, max] bleibt. */
    schritt(abweichung: number, dtSekunden: number, min: number, max: number): number {
        const p = this.kp * abweichung;
        this.integral += this.ki * abweichung * dtSekunden;
        this.integral = Math.min(Math.max(this.integral, min - p), max - p);
        return p + this.integral;
    }

    reset(wert = 0): void {
        this.integral = wert;
    }
}
