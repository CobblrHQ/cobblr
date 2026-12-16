/** The words the server uses when Bambu refused the stored token. The button
 *  that signs in again sits beside any message that says so. */
export function bambuSignInExpired(message: string | null | undefined): boolean {
  return !!message && /sign-in has expired|sign in again/i.test(message);
}
