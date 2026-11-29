// Normalize the target origin so prep and k6 can compare it exactly.
export function targetUrl(value) {
  const url = String(value || '').replace(/\/+$/, '');
  const originPattern = /^https?:\/\/(?:[a-z0-9.-]+|\[[a-f0-9:]+\])(?::[0-9]+)?$/i;

  if (!originPattern.test(url)) {
    throw new Error('Set BASE_URL to the HTTP(S) origin of the target ALB.');
  }

  return url;
}

// Parse a numeric setting and reject values outside its supported range.
export function integer(value, name, fallback, min, max) {
  const result = value === undefined ? fallback : Number(value);

  if (!Number.isSafeInteger(result) || result < min || result > max) {
    throw new Error(`${name} must be an integer from ${min} to ${max}.`);
  }

  return result;
}

// Require the operator to explicitly confirm which deployment receives writes.
export function verifyConfirmation(env, baseUrl) {
  if (env.CONFIRM_TARGET !== baseUrl) {
    throw new Error('Set CONFIRM_TARGET to the exact BASE_URL to authorize writes to that deployment.');
  }
}

// Build the disposable pass-product payload used by prep and admin journeys.
export function passProduct(name, passType, visitLimit = null) {
  return {
    name,
    passType,
    visitLimit,
    price: 0,
    currency: 'CAD',
    isRenewable: false,
  };
}
