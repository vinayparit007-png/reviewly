import { UserService } from "./users";

const service = new UserService();

export async function handleGetUser(req: { params: { id: string } }) {
  const user = await service.getUserById(req.params.id);
  return { status: 200, body: user.email };
}
