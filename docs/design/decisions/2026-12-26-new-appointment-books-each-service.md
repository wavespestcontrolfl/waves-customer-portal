# 2026-12-26: New Appointment books each service as its own visit

**Decision:** With `GATE_BOOK_EACH_SERVICE` on, two or three services on one New Appointment form are saved as separate appointments: same day, start time and technician. The form looks the same. The next visits show one line per service when their dates differ.

**Context:** The owner wants every double and triple. A stop's services already share one finished-visit text, but only when each is a visit of its own, and this form saved them as one.

**Reasoning:** The list of services is the one the shared text uses, so a stop that is booked together is also told about together. All visits start at the same time, so the customer has one arrival time and auto-dispatch counts one stop. The first visit holds the time of all of them, so nobody is booked over the later services. Each service keeps its own Complete service sheet, because each records different things.

**Revisit if:** bookings from an estimate should split the same way.
