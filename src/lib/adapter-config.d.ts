// This file extends the AdapterConfig type from "@types/iobroker"
export interface ConfigDevice {
    id: string;
    /** Wird vom Adapter aus ioBroker uebernommen */
    name?: string;
    verbrauch: number | string;
    aktiv?: boolean;
    analog?: boolean | number | null;
    analog_min?: number | string;
    analog_max?: number | string;
    /** Mindestzeit zwischen Schaltvorgaengen in s */
    delay?: number | string;
    /** Maximale Laufzeit pro Tag in min */
    max_laufzeit?: number | string;
    /** Aus Version 2, wird nicht mehr geschaltet */
    erzeuger?: boolean | number | null;
}

declare global {
    namespace ioBroker {
        interface AdapterConfig {
            devices: ConfigDevice[];
            evcc_url: string;
            /** Datenpunkt des Zaehlers fuer den Hausverbrauch in W */
            hauszaehler: string;
            /** Optional: Adresse des Zaehlers (Modbus TCP) fuer schnelles Messen beim Schalten */
            zaehler_adresse?: string;
            zaehler_id?: number | string;
            testlauf?: boolean;
            start_soc: number | string;
            test_soc: number | string;
            min_pv: number | string;
            reserve: number | string;
            kp: number | string;
            ki: number | string;
        }
    }
}
