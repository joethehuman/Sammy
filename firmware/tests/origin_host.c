#include <assert.h>
#include <stddef.h>

#define SAMMY_APP_ORIGIN "https://sammy.example.test:8443"
#include "../main/sammy_origin.h"

int main(void)
{
    assert(sammy_binding_matches("https://sammy.example.test:8443/api/voice/family"));
    assert(!sammy_binding_matches(NULL));
    assert(!sammy_binding_matches("https://sammy.example.test/api/voice/family"));
    assert(!sammy_binding_matches("https://other.example.test:8443/api/voice/family"));
    assert(!sammy_binding_matches("https://sammy.example.test.other:8443/api/voice/family"));
    assert(!sammy_binding_matches("http://sammy.example.test:8443/api/voice/family"));
    assert(!sammy_binding_matches(SAMMY_APP_ORIGIN "/api/voice"));
    assert(!sammy_binding_matches(SAMMY_APP_ORIGIN "/api/voice/live"));
    assert(!sammy_binding_matches(SAMMY_APP_ORIGIN "/api/voice/device"));
    assert(!sammy_binding_matches(SAMMY_BINDING_URL "/"));
    assert(!sammy_binding_matches(SAMMY_BINDING_URL "?query"));
}
