import { useMemo, useSyncExternalStore } from "react";
import { DeployToolStateService, type StateServiceOptions } from "../lib/stateService";

export const useDeployToolState = (service: DeployToolStateService) =>
  useSyncExternalStore(service.subscribe, service.getSnapshot, service.getSnapshot);

export const useDeployToolStateService = (options: StateServiceOptions) =>
  useMemo(
    () => new DeployToolStateService(options),
    [options.initialState, options.now, options.paths],
  );
