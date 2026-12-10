var reference = document.querySelector("#booking-reference");
if (!reference || !/^CR-[A-F0-9]{8}$/.test(reference.textContent.trim())) {
  api.fail("Booking confirmation is missing a valid reference.");
}
