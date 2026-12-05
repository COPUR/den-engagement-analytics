export class AnalyticsError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(message: string, statusCode = 400, code = "analytics_error") {
    super(message);
    this.name = "AnalyticsError";
    this.statusCode = statusCode;
    this.code = code;
  }
}
