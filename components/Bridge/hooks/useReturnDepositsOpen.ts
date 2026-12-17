import { hasFrameProofSupport } from "utils/frame-sdk";
import { useQuery } from "react-query";
import { useConstants } from "@contexts/useConstants";
import { buildApiUrl } from "utils/api-base-url";
import { getFramePins, sameFramePins } from "utils/frame-mode";

export function useReturnDepositsOpen(enabled: boolean) {
  const { constants } = useConstants();
  const frame = enabled && hasFrameProofSupport() ? getFramePins(constants) : undefined;
  const check = useQuery(["return-deposits", frame], async () => {
    const response = await fetch(buildApiUrl("/api/return-deposits"), { cache: "no-store", redirect: "error" });
    return response.ok && sameFramePins(frame, (await response.json()).frame);
  }, { enabled: enabled && !!frame, refetchInterval: 30000, retry: false });
  return enabled && !!frame && check.isSuccess && check.data === true;
}
