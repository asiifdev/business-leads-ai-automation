import { Module } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { OnboardingProvisioningDispatcherService } from "./onboarding-provisioning-dispatcher.service";
import {
  InMemoryGlobalApplyLockStore,
  InMemoryProvisioningStateStore,
  LocalFileCredentialSecretStore,
  SystemClock,
} from "./onboarding-provisioning.store";
import { SafeChildProcessProvisioningRunner } from "./provisioning-runner";
import {
  PROVISIONING_APPLY_LOCK,
  PROVISIONING_CLOCK,
  PROVISIONING_CREDENTIAL_STORE,
  PROVISIONING_DISPATCHER_OPTIONS,
  PROVISIONING_RUNNER,
  PROVISIONING_STATE_STORE,
  type ProvisioningDispatcherOptions,
} from "./provisioning.types";

@Module({
  providers: [
    {
      provide: PROVISIONING_CLOCK,
      useClass: SystemClock,
    },
    {
      provide: PROVISIONING_STATE_STORE,
      useClass: InMemoryProvisioningStateStore,
    },
    {
      provide: PROVISIONING_APPLY_LOCK,
      useClass: InMemoryGlobalApplyLockStore,
    },
    {
      provide: PROVISIONING_CREDENTIAL_STORE,
      inject: [ConfigService],
      useFactory: (config: ConfigService) =>
        new LocalFileCredentialSecretStore(config.get<string>("INVLY_PROVISION_CREDENTIALS_DIR") || undefined),
    },
    {
      provide: PROVISIONING_DISPATCHER_OPTIONS,
      inject: [ConfigService],
      useFactory: (config: ConfigService): ProvisioningDispatcherOptions => ({
        defaultExecutorPath:
          config.get<string>("INVLY_PROVISION_SCRIPT") || "/Users/a/projects/invly-provisioning/invly_provision.py",
        baseDomain: config.get<string>("INVLY_BASE_DOMAIN") || "invly.id",
      }),
    },
    {
      provide: PROVISIONING_RUNNER,
      inject: [PROVISIONING_DISPATCHER_OPTIONS],
      useFactory: (opts: ProvisioningDispatcherOptions) =>
        new SafeChildProcessProvisioningRunner("python3", [opts.defaultExecutorPath]),
    },
    OnboardingProvisioningDispatcherService,
  ],
  exports: [OnboardingProvisioningDispatcherService],
})
export class OnboardingProvisioningModule {}
