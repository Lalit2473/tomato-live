export class AppError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export const fail = (status, code, message, details) => {
  throw new AppError(status, code, message, details);
};

const body = (code, message, details) => ({ error: { code, message, ...(details && { details }) } });

export function registerErrorHandling(app) {
  app.setNotFoundHandler((req, reply) => reply.code(404).send(body('NOT_FOUND', 'Route not found')));
  app.setErrorHandler((err, req, reply) => {
    if (err instanceof AppError) {
      return reply.code(err.status).send(body(err.code, err.message, err.details));
    }
    if (err.validation) {
      return reply.code(400).send(body('VALIDATION_ERROR', err.message, err.validation));
    }
    if (err.statusCode === 429) return reply.code(429).send(body('RATE_LIMITED', err.message));
    if (err.statusCode && err.statusCode < 500) {
      return reply.code(err.statusCode).send(body('BAD_REQUEST', err.message));
    }
    console.error(err);
    return reply.code(500).send(body('INTERNAL_ERROR', 'Something went wrong'));
  });
}
