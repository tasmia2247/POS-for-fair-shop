import { HttpException, HttpStatus } from '@nestjs/common';

/** Application error carrying a stable machine-readable code (TDS §10.2). */
export class AppException extends HttpException {
  constructor(
    status: HttpStatus,
    public readonly code: string,
    message: string,
    public readonly details?: unknown,
  ) {
    super({ code, message, details }, status);
  }
}

export const badRequest = (code: string, message: string, details?: unknown) =>
  new AppException(HttpStatus.BAD_REQUEST, code, message, details);
export const unauthorized = (code: string, message: string) =>
  new AppException(HttpStatus.UNAUTHORIZED, code, message);
export const forbidden = (code: string, message: string, details?: unknown) =>
  new AppException(HttpStatus.FORBIDDEN, code, message, details);
export const notFound = (entity: string) =>
  new AppException(HttpStatus.NOT_FOUND, 'NOT_FOUND', `${entity} not found`);
export const conflict = (code: string, message: string, details?: unknown) =>
  new AppException(HttpStatus.CONFLICT, code, message, details);
