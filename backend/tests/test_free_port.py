import socket

import pytest

from app.api.dagster_webserver import find_available_port


@pytest.mark.parametrize("host", ["127.0.0.1", ""])
def test_a_port_another_program_listens_on_is_not_free(host):
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as other:
        other.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)  # as uvicorn does
        other.bind((host, 0))
        other.listen()
        taken = other.getsockname()[1]
        assert find_available_port(taken, 20) != taken
