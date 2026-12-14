import { AppError } from '@/middleware/error-handler.js';

interface LoggingConfigurationSource {
  isConfigured(): boolean;
}

export class LoggingFeatureService {
  private available = false;
  private unavailableReason: string | null = null;
  private capacityExhausted = false;
  private capacityReason: string | null = null;
  /** Environments over their share of a full structured-log store: only these are refused while it is full. */
  private exhaustedEnvironments = new Set<string>();
  private environmentCapacityReason: string | null = null;

  constructor(private readonly source: LoggingConfigurationSource) {}

  isEnabled(): boolean {
    return this.source.isConfigured();
  }

  isAvailable(): boolean {
    return this.isEnabled() && this.available;
  }

  markAvailable(): void {
    this.available = true;
    this.unavailableReason = null;
  }

  markUnavailable(reason: string): void {
    this.available = false;
    this.unavailableReason = reason;
  }

  markCapacityAvailable(): void {
    this.capacityExhausted = false;
    this.capacityReason = null;
  }

  markCapacityExhausted(reason: string): void {
    this.capacityExhausted = true;
    this.capacityReason = reason;
  }

  /** Replaces the environments refused for storage (an empty list refuses none). */
  markEnvironmentsCapacityExhausted(environmentIds: string[], reason: string | null): void {
    this.exhaustedEnvironments = new Set(environmentIds);
    this.environmentCapacityReason = environmentIds.length > 0 ? reason : null;
  }

  isEnvironmentCapacityExhausted(environmentId: string): boolean {
    return this.exhaustedEnvironments.has(environmentId);
  }

  getStatus(): {
    enabled: boolean;
    available: boolean;
    unavailableReason: string | null;
    capacityExhausted: boolean;
    capacityReason: string | null;
  } {
    return {
      enabled: this.isEnabled(),
      available: this.isAvailable(),
      unavailableReason: this.unavailableReason,
      capacityExhausted: this.capacityExhausted,
      capacityReason: this.capacityReason,
    };
  }

  requireEnabled(): void {
    if (!this.isEnabled()) {
      throw new AppError(503, 'LOGGING_DISABLED', 'External logging is disabled');
    }
  }

  requireAvailableForStorage(): void {
    this.requireEnabled();
    if (!this.available) {
      throw new AppError(503, 'LOGGING_UNAVAILABLE', 'External logging storage is unavailable');
    }
  }

  requireAvailableForIngest(environmentId?: string): void {
    // Log producers keep posting while logging is off; each refusal is expected, not a fault to report. The console and
    // agents that meet disabled logging (requireEnabled) keep their warning.
    if (!this.isEnabled()) {
      throw new AppError(503, 'LOGGING_DISABLED', 'External logging is disabled', undefined, { expected: true });
    }
    this.requireAvailableForStorage();
    if (this.capacityExhausted) {
      throw new AppError(
        507,
        'LOGGING_CAPACITY_EXHAUSTED',
        this.capacityReason ?? 'External logging storage capacity is exhausted'
      );
    }
    if (environmentId && this.exhaustedEnvironments.has(environmentId)) {
      throw new AppError(
        507,
        'LOGGING_CAPACITY_EXHAUSTED',
        this.environmentCapacityReason ?? 'This logging environment has used its share of the log storage'
      );
    }
  }
}
