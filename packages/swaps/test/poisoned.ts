const SECRET = 'canary-credential-0123';
const HOST = 'rpc.example';
const URL = `https://${HOST}/v2/${SECRET}`;

/** An error whose message, name and constructor name all carry a credential and a URL. */
export const poisoned = () => {
  const Leaky = { [`Leaky ${URL} ${SECRET}`]: class extends Error {} }[`Leaky ${URL} ${SECRET}`];
  const error = new Leaky(`${URL} rejected ${SECRET}`);
  error.name = `${URL} ${SECRET}`;
  return error;
};

/** Everything logged, as text, an error object's message, name and constructor included. */
export const logText = (logged: unknown) =>
  JSON.stringify(logged, (_key, value: unknown) => {
    if (typeof value === 'bigint') return value.toString();
    if (value instanceof Error) return `${value.constructor.name} ${value.name} ${value.message}`;
    return value;
  });

/** Whether logged fields carry any of {@link poisoned}'s text. */
export const carriesPoison = (logged: unknown) => {
  const text = logText(logged);
  return text.includes(SECRET) || text.includes(HOST);
};
