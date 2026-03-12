// src/App.jsx
import Navbar from "./components/Navbar";
import Footer from "./components/Footer";
import { Outlet, useLocation, useParams } from "react-router-dom";
import { SocketProvider } from "./context/SocketContext";
import { RoomProvider } from "./context/RoomContext";

const App = () => {
	const { roomId } = useParams();
	const location = useLocation();
	const username = localStorage.getItem("username") || "Guest";
	const isRoomRoute = location.pathname.startsWith("/room/");

	return (
		<SocketProvider roomId={roomId} username={username}>
			<RoomProvider>
				<div className="min-h-screen w-full flex flex-col overflow-x-hidden">
					<Navbar />
					<main className={isRoomRoute ? "flex-grow w-full" : "flex-grow p-4"}>
						<Outlet />
					</main>
					{!isRoomRoute && <Footer />}
				</div>
			</RoomProvider>
		</SocketProvider>
	);
};

export default App;
