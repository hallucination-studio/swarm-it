export class NotFoundError extends Error {
  readonly statusCode = 404;
}

export class RequestError extends Error {
  constructor(message: string, readonly statusCode = 400) {
    super(message);
  }
}

export class UnauthorizedError extends Error {
  readonly statusCode = 401;
  constructor(message = "Invalid or missing webhook token") {
    super(message);
  }
}
