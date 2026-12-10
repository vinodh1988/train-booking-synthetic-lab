var data = JSON.parse(response.getResponseBody());
if (data.status !== "confirmed" || !/^CR-[A-F0-9]{8}$/.test(data.reference || "")) {
  api.fail("Booking confirmation is missing a valid reference.");
}
