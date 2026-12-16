// The player calls resume() on an audio context that the autoplay policy
// still blocks and does not wait for the result. Firefox and Chrome 159
// reject that pending promise when the player closes the context, and Vitest
// reports the rejection as an unhandled error.
//
// Only that case is taken out here: when close() is called on a context, the
// resume() promises that context has handed out so far are marked as handled.
// A resume() that settled earlier is not affected (its rejection has been
// reported already), and nothing else is: a rejection from any other call,
// from a resume() after close(), or from another context still fails the
// run, including one with the same message.

const resumes = new WeakMap(); // context -> its resume() promises
const { resume, close } = AudioContext.prototype;

AudioContext.prototype.resume = function (...args) {
  const promise = resume.apply(this, args);
  if (!resumes.has(this)) resumes.set(this, []);
  resumes.get(this).push(promise);
  return promise;
};

AudioContext.prototype.close = function (...args) {
  for (const promise of resumes.get(this) || []) promise.catch(() => {});
  resumes.delete(this);
  return close.apply(this, args);
};
