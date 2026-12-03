import type express from 'express';

import {
  AUTH_CONFIG_CORRUPT_CODE,
  AUTH_CONFIG_CORRUPT_MESSAGE,
  authService,
  type AuthCapabilities
} from '../services/auth-service.js';

export const AUTH_REQUIRED_MESSAGE = 'Authentication required.';
export const AUTH_REQUIRED_HEADER = 'x-foldergram-auth-required';
export const AUTH_FORBIDDEN_MESSAGE = 'You do not have permission to perform this action.';

function isSafeReadMethod(method: string): boolean {
  return method === 'GET' || method === 'HEAD' || method === 'OPTIONS';
}

function isDiagnosticStatusRoute(request: express.Request): boolean {
  const method = request.method.toUpperCase();
  const routePath = request.path;
  return method === 'GET' && (routePath === '/health' || routePath === '/ready' || routePath === '/auth/status');
}

function isPublicApiRoute(request: express.Request): boolean {
  const method = request.method.toUpperCase();
  const path = request.path;
  const isShareReadRoute = path.startsWith('/share/') && isSafeReadMethod(method);
  const isShareUnlockRoute =
    method === 'POST' &&
    path.startsWith('/share/folders/') &&
    (path.endsWith('/unlock-link') || path.endsWith('/unlock-password'));

  return (
    isDiagnosticStatusRoute(request) ||
    (method === 'GET' && path === '/appearance') ||
    (method === 'POST' && (path === '/auth/login' || path === '/auth/logout' || path === '/auth/unlock-admin')) ||
    isShareReadRoute ||
    isShareUnlockRoute
  );
}

function sendAuthCorruptError(response: express.Response): void {
  authService.setNoStoreHeaders(response);
  response.status(503).json({
    code: AUTH_CONFIG_CORRUPT_CODE,
    message: AUTH_CONFIG_CORRUPT_MESSAGE
  });
}

export function requireApiAuthentication(
  request: express.Request,
  response: express.Response,
  next: express.NextFunction
): void {
  if (authService.isCorrupt()) {
    if (isDiagnosticStatusRoute(request)) {
      next();
      return;
    }

    sendAuthCorruptError(response);
    return;
  }

  if (!authService.isEnabled()) {
    next();
    return;
  }

  if (isPublicApiRoute(request)) {
    next();
    return;
  }

  if (authService.isAuthenticatedRequest(request)) {
    authService.setNoStoreHeaders(response);
    response.setHeader('Vary', 'Cookie');
    next();
    return;
  }

  if (authService.isPublicViewerAccessEnabled() && isSafeReadMethod(request.method.toUpperCase())) {
    authService.setNoStoreHeaders(response);
    response.setHeader('Vary', 'Cookie');
    next();
    return;
  }

  authService.setNoStoreHeaders(response);
  response.setHeader(AUTH_REQUIRED_HEADER, '1');
  response.status(401).json({ message: AUTH_REQUIRED_MESSAGE });
}

export function requireMediaAuthentication(
  request: express.Request,
  response: express.Response,
  next: express.NextFunction
): void {
  if (authService.isCorrupt()) {
    sendAuthCorruptError(response);
    return;
  }

  if (!authService.isEnabled()) {
    next();
    return;
  }

  if (authService.isAuthenticatedRequest(request)) {
    authService.setNoStoreHeaders(response);
    response.setHeader('Vary', 'Cookie');
    next();
    return;
  }

  if (authService.isPublicViewerAccessEnabled()) {
    authService.setNoStoreHeaders(response);
    response.setHeader('Vary', 'Cookie');
    next();
    return;
  }

  authService.setNoStoreHeaders(response);
  response.setHeader(AUTH_REQUIRED_HEADER, '1');
  response.status(401).type('text/plain').send(AUTH_REQUIRED_MESSAGE);
}

export function requireCapability(
  capability: keyof AuthCapabilities,
  message = AUTH_FORBIDDEN_MESSAGE
): express.RequestHandler {
  return (request, response, next) => {
    if (authService.isCorrupt()) {
      sendAuthCorruptError(response);
      return;
    }

    if (!authService.isAuthenticatedRequest(request)) {
      authService.setNoStoreHeaders(response);
      response.setHeader(AUTH_REQUIRED_HEADER, '1');
      response.status(401).json({ message: AUTH_REQUIRED_MESSAGE });
      return;
    }

    if (!authService.hasCapability(request, capability)) {
      authService.setNoStoreHeaders(response);
      response.status(403).json({ message });
      return;
    }

    authService.setNoStoreHeaders(response);
    response.setHeader('Vary', 'Cookie');
    next();
  };
}
