import { ArgumentsHost, Catch, ExceptionFilter, HttpException, HttpStatus, Logger } from '@nestjs/common';
import type { Request, Response } from 'express';
import { QueryFailedError } from 'typeorm';
import { AppException } from './errors.js';

const STATUS_CODES: Record<number, string> = {
  400: 'VALIDATION_ERROR',
  401: 'UNAUTHENTICATED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  409: 'CONFLICT',
  429: 'TOO_MANY_REQUESTS',
};

/** Maps PostgreSQL integrity errors raised by constraints/triggers to API errors. */
function fromDatabaseError(err: QueryFailedError): { status: number; code: string; message: string } | null {
  const driver = (err as unknown as { driverError?: { code?: string; constraint?: string; message?: string } })
    .driverError;
  switch (driver?.code) {
    case '23505':
      return { status: 409, code: 'DUPLICATE', message: 'A record with the same unique value already exists' };
    case '23503':
      return { status: 409, code: 'REFERENCE_CONFLICT', message: 'The record is referenced by, or refers to, other data' };
    case '23514':
      return { status: 409, code: 'CONSTRAINT_VIOLATION', message: 'The operation violates a data integrity rule' };
    case '22P02':
      return { status: 400, code: 'VALIDATION_ERROR', message: 'Invalid value supplied' };
    case 'P0001': // RAISE EXCEPTION from integrity triggers
      return { status: 409, code: 'INTEGRITY_RULE', message: driver.message ?? 'Integrity rule violated' };
    case '40001':
    case '40P01':
      return { status: 409, code: 'CONCURRENT_UPDATE', message: 'The record was changed concurrently, please retry' };
    default:
      return null;
  }
}

@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger('Http');

  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const res = ctx.getResponse<Response>();
    const req = ctx.getRequest<Request & { requestId?: string }>();
    const requestId = req.requestId;

    let status = HttpStatus.INTERNAL_SERVER_ERROR;
    let code = 'INTERNAL_ERROR';
    let message = 'Unexpected error';
    let details: unknown;

    if (exception instanceof AppException) {
      status = exception.getStatus();
      code = exception.code;
      message = exception.message;
      details = exception.details;
    } else if (exception instanceof HttpException) {
      status = exception.getStatus();
      code = STATUS_CODES[status] ?? 'ERROR';
      const body = exception.getResponse();
      if (typeof body === 'string') {
        message = body;
      } else {
        const b = body as { message?: string | string[]; error?: string };
        if (Array.isArray(b.message)) {
          message = 'Validation failed';
          details = b.message;
        } else {
          message = b.message ?? b.error ?? exception.message;
        }
      }
    } else if (exception instanceof QueryFailedError) {
      const mapped = fromDatabaseError(exception);
      if (mapped) ({ status, code, message } = mapped);
    }

    if (status >= 500) {
      this.logger.error(
        `[${requestId}] ${req.method} ${req.originalUrl} failed`,
        exception instanceof Error ? exception.stack : String(exception),
      );
    }
    res.status(status).json({ code, message, details, requestId });
  }
}
