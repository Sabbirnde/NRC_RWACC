declare module "snarkjs" {
  export const groth16: {
    fullProve(
      input: Record<string, unknown>,
      wasmFile: string | Uint8Array,
      zkeyFile: string | Uint8Array,
      logger?: unknown,
      wtnsCalcOptions?: { singleThread?: boolean },
      proverOptions?: { singleThread?: boolean }
    ): Promise<{
      proof: {
        pi_a: [string, string, string];
        pi_b: [[string, string], [string, string], [string, string]];
        pi_c: [string, string, string];
        protocol: string;
        curve: string;
      };
      publicSignals: string[];
    }>;
    verify(
      vkey: Record<string, unknown>,
      publicSignals: string[],
      proof: Record<string, unknown>
    ): Promise<boolean>;
  };
}

declare module "circomlibjs" {
  export interface PoseidonFn {
    (inputs: Array<bigint | number | string>): Uint8Array;
    F: {
      toObject(v: Uint8Array): bigint;
      e(v: bigint | number | string): Uint8Array;
    };
  }
  export function buildPoseidon(): Promise<PoseidonFn>;
}
