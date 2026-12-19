export class AppError extends Error {
  constructor(message, { code = '', retryable = false } = {}) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.retryable = retryable;
  }
}

/** Token tidak valid / kedaluwarsa → paksa login ulang. */
export class AuthError extends AppError {
  constructor(message = 'Sesi berakhir. Silakan login ulang.') {
    super(message, { code: 'AUTH', retryable: false });
    this.name = 'AuthError';
  }
}
