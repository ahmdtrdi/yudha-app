import {
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  InternalServerErrorException,
  Logger,
} from '@nestjs/common';
import { ApiExceptionFilter } from './api-exception.filter';

describe('ApiExceptionFilter stable envelope', () => {
  afterEach(() => jest.restoreAllMocks());

  it.each([
    [new BadRequestException('invalid input'), 400, 'VALIDATION_FAILED'],
    [
      new ConflictException('IDEMPOTENCY_KEY_REUSED'),
      409,
      'IDEMPOTENCY_KEY_REUSED',
    ],
    [
      new HttpException('Too Many Requests', HttpStatus.TOO_MANY_REQUESTS),
      429,
      'RATE_LIMITED',
    ],
  ])('maps %p to a stable error code without 500 error logging', (exception, status, code) => {
    const errorLog = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    const json = jest.fn();
    const statusMethod = jest.fn().mockReturnValue({ json });
    const setHeader = jest.fn();
    const host = {
      switchToHttp: () => ({
        getResponse: () => ({ status: statusMethod, setHeader }),
        getRequest: () => ({
          method: 'POST',
          originalUrl: '/auth/login',
          headers: { 'x-request-id': 'request-1' },
        }),
      }),
    };
    new ApiExceptionFilter().catch(exception, host as any);
    expect(statusMethod).toHaveBeenCalledWith(status);
    expect(errorLog).not.toHaveBeenCalled();
    expect(json).toHaveBeenCalledWith({
      error: {
        code,
        message:
          code === 'IDEMPOTENCY_KEY_REUSED'
            ? 'Kunci idempotensi sudah digunakan untuk permintaan yang berbeda.'
            : exception.message,
        details: {},
        requestId: 'request-1',
      },
    });
  });

  it('logs 500 errors with request context and stack without leaking internals', () => {
    const errorLog = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    const json = jest.fn();
    const statusMethod = jest.fn().mockReturnValue({ json });
    const setHeader = jest.fn();
    const host = {
      switchToHttp: () => ({
        getResponse: () => ({ status: statusMethod, setHeader }),
        getRequest: () => ({
          method: 'GET',
          originalUrl: '/lobby/summary',
          headers: { 'x-request-id': 'req-500' },
        }),
      }),
    };

    const unexpected = new Error('database connection refused');
    new ApiExceptionFilter().catch(unexpected, host as any);

    expect(statusMethod).toHaveBeenCalledWith(500);
    expect(json).toHaveBeenCalledWith({
      error: {
        code: 'INTERNAL_ERROR',
        message: 'Internal server error.',
        details: {},
        requestId: 'req-500',
      },
    });
    expect(errorLog).toHaveBeenCalledWith(
      expect.stringContaining(
        '[req-500] GET /lobby/summary -> 500 (INTERNAL_ERROR): database connection refused',
      ),
      unexpected.stack,
    );

    errorLog.mockClear();
    const http500 = new InternalServerErrorException('RPC timeout');
    new ApiExceptionFilter().catch(http500, host as any);
    expect(errorLog).toHaveBeenCalledWith(
      expect.stringContaining(
        '[req-500] GET /lobby/summary -> 500 (INTERNAL_ERROR): RPC timeout',
      ),
      http500.stack,
    );
  });
});
